/**
 * Stall watchdog + load progress, built on the pipeline flight recorder
 * (`diagnostics.ts`). Framework-free; the React tier (`react/diagnostics.tsx`)
 * and the viewer app both sit on top of this.
 *
 * `diagnosticsSnapshot()` is pull-only, so something has to poll it. This module
 * owns that single poll: while anyone is subscribed it samples the pipeline,
 * decides whether the viewer is STALLED, and — on a stall — logs a report to
 * the console and saves it to localStorage so it survives the reflexive page
 * refresh. Nothing runs until the first `subscribeDiagnostics` call.
 */

import { diagnosticsSnapshot, noteDiagEvent, type DiagnosticsSnapshot } from './diagnostics.js';

/** An op pending longer than this is a stall (a healthy tile takes well under 2 s). */
export const STALL_MS = 10_000;
/** Poll period while subscribed — fast enough for a smooth loading bar. */
const POLL_MS = 200;
const STORAGE_KEY = 'fitsgl:last-stall-report';

/**
 * Stages nothing waits on: the disk write-through, and the durable-storage
 * request (Firefox keeps it pending behind a permission prompt indefinitely).
 * Long-pending ops here are reported but are not a stall.
 */
const BACKGROUND_STAGES = new Set(['disk-put', 'storage-persist']);

/** How much of the current view is on screen at full resolution. */
export interface TileLoadProgress {
  /** Visible tiles (summed over bands) that are drawn at the target level. */
  loaded: number;
  /** Visible tiles the view needs at the target level (permanent gaps excluded). */
  needed: number;
  /** `loaded / needed`, 1 when nothing is needed. */
  fraction: number;
  /** True while any needed tile is still missing. */
  loading: boolean;
}

export interface DiagnosticsReport {
  reason: string;
  url: string;
  userAgent: string;
  hardwareConcurrency: number | null;
  deviceMemoryGb: number | null;
  connection: string | null;
  online: boolean;
  documentHidden: boolean;
  /** Host-supplied context (e.g. a stress driver's action log). */
  extra: Record<string, unknown>;
  /** Tail of the browser's resource-timing buffer: the most recent requests. */
  recentRequests: Array<{ url: string; ms: number; bytes: number; protocol: string }>;
  snapshot: DiagnosticsSnapshot;
}

/** What subscribers receive on every poll. */
export interface DiagnosticsState {
  snapshot: DiagnosticsSnapshot;
  /** Why the viewer counts as stalled, or null when healthy. */
  stall: string | null;
  /** Load progress of the live view, or null when no viewer is mounted. */
  progress: TileLoadProgress | null;
}

interface ViewerGauge {
  msSinceLastFrame: number | null;
  renderScheduled: boolean;
  contextLost: boolean;
  destroyed: boolean;
  visiblePerBand: Array<{ resident: number; loading: number; absent: number; orphan: number }>;
}

function viewerGauges(snap: DiagnosticsSnapshot): ViewerGauge[] {
  return Object.entries(snap.gauges)
    .filter(([k, v]) => k.startsWith('viewer#') && typeof v === 'object' && v !== null)
    .map(([, v]) => v as ViewerGauge)
    .filter((v) => !v.destroyed);
}

/** Load progress of the live view(s) in `snap`, or null when no viewer is mounted. */
export function tileLoadProgress(snap: DiagnosticsSnapshot): TileLoadProgress | null {
  const viewers = viewerGauges(snap);
  if (viewers.length === 0) return null;
  let loaded = 0;
  let missing = 0;
  for (const v of viewers) {
    for (const b of v.visiblePerBand) {
      loaded += b.resident;
      missing += b.loading + b.orphan;
    }
  }
  const needed = loaded + missing;
  return { loaded, needed, fraction: needed === 0 ? 1 : loaded / needed, loading: missing > 0 };
}

/**
 * How many foreground operations have finished (any outcome) so far. The poll
 * compares this between samples to tell "slow but progressing" from "stuck".
 */
export function completedOps(snap: DiagnosticsSnapshot): number {
  let n = 0;
  for (const [stage, s] of Object.entries(snap.stages)) {
    if (!BACKGROUND_STAGES.has(stage)) n += s.ok + s.failed + s.aborted;
  }
  return n;
}

/**
 * Why the viewer counts as stalled right now, or null when healthy.
 *
 * `msSinceProgress` is how long it has been since any foreground operation
 * completed (the poll supplies it; omit it to judge the snapshot alone). Ops
 * pending past the threshold are a stall only when NOTHING has completed for
 * that long too — a cold CDN or a deep fetch queue makes individual tiles slow
 * while the pipeline as a whole keeps delivering, and that is not a stall.
 */
export function stallReason(snap: DiagnosticsSnapshot, msSinceProgress: number = Infinity): string | null {
  const reasons: string[] = [];
  const progressing = msSinceProgress < snap.stallMs;
  // `tile` wraps the per-stage ops; name the specific foreground stage when
  // there is one.
  const foreground = snap.stalled.filter((o) => !BACKGROUND_STAGES.has(o.stage));
  const specific = foreground.filter((o) => o.stage !== 'tile');
  const listed = specific.length > 0 ? specific : foreground;
  if (listed.length > 0 && !progressing) {
    const byStage = new Map<string, number>();
    for (const o of listed) byStage.set(o.stage, (byStage.get(o.stage) ?? 0) + 1);
    const oldest = listed[0]!;
    reasons.push(
      `${listed.length} operation(s) pending > ${snap.stallMs / 1000}s — ` +
        [...byStage].map(([s, n]) => `${s}×${n}`).join(', ') +
        ` (oldest: ${oldest.stage} ${oldest.label}, ${(oldest.ageMs / 1000).toFixed(0)}s)`,
    );
  }
  for (const v of viewerGauges(snap)) {
    if (v.contextLost) reasons.push('WebGL context lost');
    const orphans = v.visiblePerBand.reduce((n, b) => n + b.orphan, 0);
    if (
      orphans > 0 &&
      !v.renderScheduled &&
      v.msSinceLastFrame !== null &&
      v.msSinceLastFrame > snap.stallMs
    ) {
      reasons.push(
        `${orphans} visible tile(s) missing with nothing loading them and no frame scheduled ` +
          `(${(v.msSinceLastFrame / 1000).toFixed(0)}s since last frame)`,
      );
    }
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
}

let reportExtra: () => Record<string, unknown> = () => ({});

/** Register host context to embed in every report (e.g. a stress driver's log). */
export function setDiagnosticsReportExtra(provider: () => Record<string, unknown>): void {
  reportExtra = provider;
}

/** A self-contained, JSON-serializable report for a bug report or issue. */
export function buildDiagnosticsReport(reason: string = 'manual report'): DiagnosticsReport {
  const hasDom = typeof window !== 'undefined' && typeof navigator !== 'undefined';
  const nav = (hasDom ? navigator : {}) as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string; downlink?: number; rtt?: number };
  };
  const conn = nav.connection;
  const resources =
    typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
      ? (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
      : [];
  let extra: Record<string, unknown> = {};
  try {
    extra = reportExtra();
  } catch {
    /* a broken provider must not break the report */
  }
  return {
    reason,
    url: hasDom ? window.location.href : '',
    userAgent: nav.userAgent ?? '',
    hardwareConcurrency: nav.hardwareConcurrency ?? null,
    deviceMemoryGb: nav.deviceMemory ?? null,
    connection:
      conn !== undefined
        ? `${conn.effectiveType ?? '?'} ↓${conn.downlink ?? '?'}Mbps rtt ${conn.rtt ?? '?'}ms`
        : null,
    online: nav.onLine ?? true,
    documentHidden: typeof document !== 'undefined' ? document.hidden : false,
    extra,
    recentRequests: resources.slice(-40).map((r) => ({
      url: r.name.split('?')[0]!.split('/').slice(-2).join('/'),
      ms: Math.round(r.duration),
      bytes: r.transferSize,
      protocol: r.nextHopProtocol,
    })),
    snapshot: diagnosticsSnapshot(STALL_MS),
  };
}

/** The report saved at the most recent stall (survives a page refresh), or null. */
export function lastStallReport(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

export function clearLastStallReport(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

// ---- the shared poll -------------------------------------------------------

const listeners = new Set<(state: DiagnosticsState) => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let current: DiagnosticsState | null = null;
let stallCount = 0;

let lastCompleted = -1;
let lastProgressAt = 0;

function sample(): DiagnosticsState {
  const snapshot = diagnosticsSnapshot(STALL_MS);
  const completed = completedOps(snapshot);
  if (completed !== lastCompleted) {
    lastCompleted = completed;
    lastProgressAt = snapshot.uptimeMs;
  }
  return {
    snapshot,
    stall: stallReason(snapshot, snapshot.uptimeMs - lastProgressAt),
    progress: tileLoadProgress(snapshot),
  };
}

function tick(): void {
  // A hidden tab gets no animation frames and throttled timers — not a stall.
  if (typeof document !== 'undefined' && document.hidden) return;
  const next = sample();
  const prevStall = current?.stall ?? null;
  if (next.stall !== null && prevStall === null) {
    stallCount++;
    noteDiagEvent('stall-detected', next.stall);
    const report = buildDiagnosticsReport(next.stall);
    console.warn(`[fitsgl] viewer stalled: ${next.stall}`, report);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(report, null, 1));
      }
    } catch {
      /* storage unavailable — the console copy stands */
    }
  } else if (next.stall === null && prevStall !== null) {
    noteDiagEvent('stall-cleared', prevStall);
  }
  current = next;
  for (const l of listeners) l(next);
}

/**
 * Subscribe to the stall watchdog / progress poll. The poll runs only while
 * there is at least one subscriber; the listener is called on every sample
 * (~5 Hz). Returns the unsubscribe function.
 */
export function subscribeDiagnostics(listener: (state: DiagnosticsState) => void): () => void {
  listeners.add(listener);
  if (timer === null) {
    timer = setInterval(tick, POLL_MS);
    (timer as { unref?: () => void }).unref?.();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** The latest sample (taking one now if the poll has not produced any yet). */
export function currentDiagnostics(): DiagnosticsState {
  if (current === null) current = sample();
  return current;
}

/** How many distinct stalls the watchdog has seen this page load. */
export function diagnosticsStallCount(): number {
  return stallCount;
}
