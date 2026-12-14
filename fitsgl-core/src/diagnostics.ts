/**
 * Pipeline diagnostics — a tiny always-on flight recorder for the tile pipeline.
 *
 * The tile path is a chain of awaits (file open → tile index → disk read →
 * network → decode → GPU upload) with in-flight de-duplication at two layers. A
 * promise that never settles anywhere in that chain shows up to the user only as
 * "the viewer froze at low resolution", with nothing in the console. This module
 * makes that state observable: every async stage registers itself while pending,
 * so one `diagnosticsSnapshot()` says WHICH stage is holding things up and for
 * how long.
 *
 * Deliberately dumb and cheap: a module-level map of pending ops, per-stage
 * counters, a bounded event ring, and pull-only "gauges" (callbacks evaluated at
 * snapshot time, so they cost nothing per frame). No timers, no DOM, no
 * allocation beyond one small record per op — safe under Node and at tile-burst
 * rates. It only observes; it never changes pipeline behavior.
 */

/** How an op ended. `abort` is a deliberate cancellation, not a failure. */
export type DiagOutcome = 'ok' | 'error' | 'abort';

export interface DiagPendingOp {
  id: number;
  stage: string;
  label: string;
  /** How long the op has been pending, ms. */
  ageMs: number;
}

export interface DiagStageStats {
  started: number;
  ok: number;
  failed: number;
  aborted: number;
  pending: number;
  /** Longest COMPLETED duration, ms. */
  maxMs: number;
  /** Age of the oldest still-pending op, ms (0 when none). */
  oldestPendingMs: number;
}

export interface DiagEvent {
  /** ms since the diagnostics module loaded. */
  t: number;
  kind: string;
  detail: string;
}

export interface DiagnosticsSnapshot {
  /** Wall-clock ISO timestamp of the snapshot. */
  at: string;
  /** ms since the diagnostics module loaded. */
  uptimeMs: number;
  stages: Record<string, DiagStageStats>;
  /** Pending ops, oldest first (capped). */
  pending: DiagPendingOp[];
  /** Total pending ops (may exceed `pending.length`). */
  pendingTotal: number;
  /** The subset of pending ops older than `stallMs`, oldest first (capped). */
  stalled: DiagPendingOp[];
  stallMs: number;
  /** Live component state, pulled at snapshot time. */
  gauges: Record<string, unknown>;
  /** Recent notable events (errors, worker faults, context loss …), oldest first. */
  events: DiagEvent[];
}

interface Op {
  id: number;
  stage: string;
  label: string;
  start: number;
}

interface Counters {
  started: number;
  ok: number;
  failed: number;
  aborted: number;
  maxMs: number;
}

const MAX_EVENTS = 300;
const MAX_LISTED_OPS = 60;

const now = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

const origin = now();
const pending = new Map<number, Op>();
const counters = new Map<string, Counters>();
const events: DiagEvent[] = [];
const gauges = new Map<string, () => unknown>();
let nextOpId = 1;
let nextGaugeId = 1;

function countersFor(stage: string): Counters {
  let c = counters.get(stage);
  if (c === undefined) {
    c = { started: 0, ok: 0, failed: 0, aborted: 0, maxMs: 0 };
    counters.set(stage, c);
  }
  return c;
}

function describe(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return String(e);
}

function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

/** Record a notable one-off event (an error, a worker fault, a context loss …). */
export function noteDiagEvent(kind: string, detail: string = ''): void {
  events.push({ t: Math.round(now() - origin), kind, detail });
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

/**
 * Mark an async stage as started. Call the returned function exactly once when it
 * settles (extra calls are ignored). Failures are also written to the event ring.
 */
export function beginDiagOp(
  stage: string,
  label: string,
): (outcome?: DiagOutcome, detail?: string) => void {
  const op: Op = { id: nextOpId++, stage, label, start: now() };
  pending.set(op.id, op);
  const c = countersFor(stage);
  c.started++;
  return (outcome: DiagOutcome = 'ok', detail?: string): void => {
    if (!pending.delete(op.id)) return;
    const ms = now() - op.start;
    if (outcome === 'ok') {
      c.ok++;
      if (ms > c.maxMs) c.maxMs = ms;
    } else if (outcome === 'abort') {
      c.aborted++;
    } else {
      c.failed++;
      noteDiagEvent(`${stage}-error`, `${label}${detail !== undefined ? ` — ${detail}` : ''}`);
    }
  };
}

/** Track a promise through a stage; returns the same promise's result/rejection. */
export function trackDiagOp<T>(stage: string, label: string, promise: Promise<T>): Promise<T> {
  const end = beginDiagOp(stage, label);
  promise.then(
    () => end('ok'),
    (e: unknown) => end(isAbort(e) ? 'abort' : 'error', describe(e)),
  );
  return promise;
}

/**
 * Register a pull-only gauge: `read` is called at snapshot time and its
 * (JSON-serializable) result reported under `name#<n>`. Returns an unregister
 * function — call it on teardown so a destroyed component stops being reported.
 */
export function registerDiagGauge(name: string, read: () => unknown): () => void {
  const key = `${name}#${nextGaugeId++}`;
  gauges.set(key, read);
  return () => {
    gauges.delete(key);
  };
}

/**
 * A point-in-time picture of the tile pipeline: per-stage counters, what is
 * pending and for how long, live component gauges, and recent error events.
 * `stallMs` only selects which pending ops are listed under `stalled`.
 */
export function diagnosticsSnapshot(stallMs: number = 10_000): DiagnosticsSnapshot {
  const t = now();
  const ops = [...pending.values()].sort((a, b) => a.start - b.start);
  const toPublic = (o: Op): DiagPendingOp => ({
    id: o.id,
    stage: o.stage,
    label: o.label,
    ageMs: Math.round(t - o.start),
  });

  const stages: Record<string, DiagStageStats> = {};
  for (const [stage, c] of counters) {
    stages[stage] = {
      started: c.started,
      ok: c.ok,
      failed: c.failed,
      aborted: c.aborted,
      pending: 0,
      maxMs: Math.round(c.maxMs),
      oldestPendingMs: 0,
    };
  }
  for (const o of ops) {
    const s = stages[o.stage];
    if (s === undefined) continue;
    s.pending++;
    const age = Math.round(t - o.start);
    if (age > s.oldestPendingMs) s.oldestPendingMs = age;
  }

  const gaugeValues: Record<string, unknown> = {};
  for (const [key, read] of gauges) {
    try {
      gaugeValues[key] = read();
    } catch (e) {
      gaugeValues[key] = `gauge threw: ${describe(e)}`;
    }
  }

  return {
    at: new Date().toISOString(),
    uptimeMs: Math.round(t - origin),
    stages,
    pending: ops.slice(0, MAX_LISTED_OPS).map(toPublic),
    pendingTotal: ops.length,
    stalled: ops
      .filter((o) => t - o.start > stallMs)
      .slice(0, MAX_LISTED_OPS)
      .map(toPublic),
    stallMs,
    gauges: gaugeValues,
    events: events.slice(),
  };
}

/** Test hook: forget all recorded state. */
export function resetDiagnostics(): void {
  pending.clear();
  counters.clear();
  events.length = 0;
  gauges.clear();
}
