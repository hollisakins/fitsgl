/**
 * Stall watchdog, diagnostics panel, and stress driver for the viewer app.
 *
 * The core keeps an always-on flight recorder of the tile pipeline
 * (`diagnosticsSnapshot`). This module turns it into something usable without
 * DevTools:
 *
 *  - A watchdog polls the snapshot and decides when the viewer is STALLED (an
 *    operation pending far too long, visible tiles that nothing is loading, a
 *    lost WebGL context). On a stall it logs a report to the console and saves
 *    it to localStorage, so it survives the reflexive page refresh.
 *  - A small on-screen panel (preview builds, or any build with `?debug`) shows
 *    the pipeline state live and offers Copy / Download of the full report.
 *  - A stress driver replays random pan / zoom / band-switch input through the
 *    real DOM event handlers until the watchdog trips — the reproducer.
 *
 * Plain DOM on purpose (no React): it must keep working while the app is stuck
 * on its loading screen, and must not add renders to the app it is observing.
 * Everything is also reachable from the console as `window.__fitsgl`.
 */

import { diagnosticsSnapshot, noteDiagEvent, type DiagnosticsSnapshot } from '@fitsgl/core';

/** An op pending longer than this is a stall (a healthy tile takes well under 2 s). */
const STALL_MS = 10_000;
const POLL_MS = 1_000;
const STORAGE_KEY = 'fitsgl:last-stall-report';
/**
 * Stages nothing waits on: the disk write-through, and the durable-storage
 * request (Firefox keeps it pending behind a permission prompt indefinitely).
 * Long-pending ops here are reported but are not a stall.
 */
const BACKGROUND_STAGES = new Set(['disk-put', 'storage-persist']);

export interface StallReport {
  reason: string;
  url: string;
  userAgent: string;
  hardwareConcurrency: number | null;
  deviceMemoryGb: number | null;
  connection: string | null;
  online: boolean;
  documentHidden: boolean;
  /** The stress driver's recent actions, when it was running. */
  stressLog: string[];
  /** Most recent network requests the browser recorded (tail of resource timing). */
  recentRequests: Array<{ url: string; ms: number; bytes: number; protocol: string }>;
  snapshot: DiagnosticsSnapshot;
}

interface ViewerGauge {
  msSinceLastFrame: number | null;
  renderScheduled: boolean;
  contextLost: boolean;
  destroyed: boolean;
  level: number;
  floorLevel: number;
  zoom: number;
  center: [number, number];
  native: [number, number];
  visiblePerBand: Array<{ resident: number; loading: number; absent: number; orphan: number }>;
}

function viewerGauges(snap: DiagnosticsSnapshot): ViewerGauge[] {
  return Object.entries(snap.gauges)
    .filter(([k, v]) => k.startsWith('viewer#') && typeof v === 'object' && v !== null)
    .map(([, v]) => v as ViewerGauge)
    .filter((v) => !v.destroyed);
}

/** Why the viewer counts as stalled right now, or null when healthy. */
export function stallReason(snap: DiagnosticsSnapshot): string | null {
  const reasons: string[] = [];
  // `tile` wraps the per-stage ops; name the specific foreground stage when
  // there is one.
  const foreground = snap.stalled.filter((o) => !BACKGROUND_STAGES.has(o.stage));
  const specific = foreground.filter((o) => o.stage !== 'tile');
  const listed = specific.length > 0 ? specific : foreground;
  if (listed.length > 0) {
    const byStage = new Map<string, number>();
    for (const o of listed) byStage.set(o.stage, (byStage.get(o.stage) ?? 0) + 1);
    const oldest = listed[0]!;
    reasons.push(
      `${listed.length} operation(s) pending > ${STALL_MS / 1000}s — ` +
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
      v.msSinceLastFrame > STALL_MS
    ) {
      reasons.push(
        `${orphans} visible tile(s) missing with nothing loading them and no frame scheduled ` +
          `(${(v.msSinceLastFrame / 1000).toFixed(0)}s since last frame)`,
      );
    }
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
}

let stressLog: string[] = [];

export function buildReport(reason: string): StallReport {
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string; downlink?: number; rtt?: number };
  };
  const conn = nav.connection;
  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  return {
    reason,
    url: window.location.href,
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    deviceMemoryGb: nav.deviceMemory ?? null,
    connection:
      conn !== undefined ? `${conn.effectiveType ?? '?'} ↓${conn.downlink ?? '?'}Mbps rtt ${conn.rtt ?? '?'}ms` : null,
    online: navigator.onLine,
    documentHidden: document.hidden,
    stressLog: stressLog.slice(-60),
    recentRequests: resources.slice(-40).map((r) => ({
      url: r.name.split('?')[0]!.split('/').slice(-2).join('/'),
      ms: Math.round(r.duration),
      bytes: r.transferSize,
      protocol: r.nextHopProtocol,
    })),
    snapshot: diagnosticsSnapshot(STALL_MS),
  };
}

// ---- stress driver ---------------------------------------------------------

export interface StressOptions {
  /** Stop after this many minutes (default 10). */
  minutes?: number;
  /** RNG seed, so a run that trips the watchdog can be replayed (default: time). */
  seed?: number;
  /** Include band switches (default true). */
  bands?: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let stressRunning = false;
let stressStop = false;
let currentStall: string | null = null;

function mainCanvas(): HTMLCanvasElement | null {
  // The tile canvas; the graticule/ruler overlays are separate canvases.
  return document.querySelector<HTMLCanvasElement>('canvas:not(.fgl-grat):not(.fgl-ruler)');
}

/**
 * Drive random pan / zoom / band-switch input through the viewer's real DOM
 * handlers until `minutes` elapse, `stopStress()` is called, or the watchdog
 * reports a stall. Resolves with the stall report, or null if none occurred.
 */
export async function stress(options: StressOptions = {}): Promise<StallReport | null> {
  if (stressRunning) throw new Error('stress: already running');
  const seed = options.seed ?? (Date.now() & 0xffffffff);
  const rand = mulberry32(seed);
  const between = (lo: number, hi: number): number => lo + rand() * (hi - lo);
  const deadline = performance.now() + (options.minutes ?? 10) * 60_000;
  const useBands = options.bands ?? true;
  stressRunning = true;
  stressStop = false;
  stressLog = [`seed ${seed}`];
  const log = (s: string): void => {
    stressLog.push(`${(performance.now() / 1000).toFixed(1)}s ${s}`);
    if (stressLog.length > 200) stressLog.splice(0, stressLog.length - 200);
  };
  noteDiagEvent('stress-start', `seed ${seed}`);
  renderPanel();

  try {
    while (!stressStop && performance.now() < deadline) {
      if (currentStall !== null) {
        noteDiagEvent('stress-stalled', currentStall);
        return buildReport(currentStall);
      }
      const canvas = mainCanvas();
      if (canvas === null) {
        await sleep(500); // still loading
        continue;
      }
      const rect = canvas.getBoundingClientRect();
      const px = between(rect.left + rect.width * 0.1, rect.right - rect.width * 0.1);
      const py = between(rect.top + rect.height * 0.1, rect.bottom - rect.height * 0.1);
      const v = viewerGauges(diagnosticsSnapshot(STALL_MS))[0];
      // The camera is unclamped, so a random walk drifts off the mosaic and then
      // exercises nothing. When the view centre leaves the image, refit ('f').
      if (
        v !== undefined &&
        (v.center[0] < 0 || v.center[1] < 0 || v.center[0] > v.native[0] || v.center[1] > v.native[1])
      ) {
        log('refit (drifted off the image)');
        canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true }));
        await sleep(100);
        continue;
      }
      const roll = rand();

      if (roll < 0.45) {
        // Zoom burst. Bias away from the limits so the walk keeps crossing levels.
        let zoomIn = rand() < 0.5;
        if (v !== undefined && v.level >= v.floorLevel) zoomIn = rand() < 0.85;
        else if (v !== undefined && v.level === 0 && v.zoom >= 1) zoomIn = rand() < 0.15;
        const n = Math.round(between(4, 40));
        const step = between(20, 140) * (zoomIn ? -1 : 1);
        log(`zoom ${zoomIn ? 'in' : 'out'} ×${n} @${Math.round(px)},${Math.round(py)}`);
        for (let i = 0; i < n && !stressStop; i++) {
          canvas.dispatchEvent(
            new WheelEvent('wheel', { deltaY: step, clientX: px, clientY: py, bubbles: true, cancelable: true }),
          );
          await sleep(16);
        }
      } else if (roll < 0.85) {
        // Drag pan: press on the canvas, move + release on window (as the viewer listens).
        const n = Math.round(between(8, 50));
        const dx = between(-40, 40);
        const dy = between(-40, 40);
        log(`pan ×${n} step ${dx.toFixed(0)},${dy.toFixed(0)}`);
        canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: px, clientY: py, bubbles: true }));
        for (let i = 1; i <= n && !stressStop; i++) {
          window.dispatchEvent(
            new MouseEvent('mousemove', { button: 0, clientX: px + dx * i, clientY: py + dy * i, bubbles: true }),
          );
          await sleep(16);
        }
        window.dispatchEvent(
          new MouseEvent('mouseup', { button: 0, clientX: px + dx * n, clientY: py + dy * n, bubbles: true }),
        );
      } else if (useBands) {
        const select = document.querySelector<HTMLSelectElement>('select[aria-label="Band"]');
        if (select !== null && select.options.length > 1) {
          const others = [...select.options].filter((o) => o.value !== select.value);
          const pick = others[Math.floor(rand() * others.length)]!;
          log(`band → ${pick.value}`);
          // React tracks the value through the native setter; a bare assignment
          // would be swallowed by its change detection.
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
          setter?.call(select, pick.value);
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      // Mostly keep moving (overlapping gestures are the suspect); sometimes pause
      // long enough for the idle prefetch / level settle to fire.
      const pause = rand() < 0.25 ? between(400, 2500) : between(0, 150);
      await sleep(pause);
    }
    // Let the last gesture's tiles land (or stall) before declaring the run clean.
    for (let i = 0; i < (STALL_MS + 3_000) / 500 && currentStall === null; i++) await sleep(500);
    if (currentStall !== null) return buildReport(currentStall);
    noteDiagEvent('stress-end', stressStop ? 'stopped' : 'completed without a stall');
    return null;
  } finally {
    stressRunning = false;
    renderPanel();
  }
}

export function stopStress(): void {
  stressStop = true;
}

// ---- panel -----------------------------------------------------------------

let panelEnabled = false;
let expanded = false;
let root: HTMLDivElement | null = null;
let lastSnap: DiagnosticsSnapshot | null = null;
let stallCount = 0;

function savedReport(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function download(text: string, name: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5_000);
}

async function copy(text: string, button: HTMLButtonElement): Promise<void> {
  const original = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied ✓';
  } catch {
    // Clipboard blocked (permissions / insecure context): fall back to a file.
    download(text, 'fitsgl-diagnostics.json');
    button.textContent = 'Downloaded ✓';
  }
  setTimeout(() => {
    button.textContent = original;
  }, 1_500);
}

function button(label: string, onClick: (b: HTMLButtonElement) => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.style.cssText =
    'font:inherit;color:inherit;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.25);' +
    'border-radius:4px;padding:2px 7px;cursor:pointer';
  b.addEventListener('click', () => onClick(b));
  return b;
}

function renderPanel(): void {
  if (!panelEnabled || lastSnap === null) return;
  if (root === null) {
    root = document.createElement('div');
    root.style.cssText =
      'position:fixed;left:12px;bottom:44px;z-index:2147483000;max-width:min(560px,90vw);' +
      'font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:#e8e8e8;' +
      'background:rgba(16,18,22,.92);border:1px solid rgba(255,255,255,.18);border-radius:6px;' +
      'box-shadow:0 4px 18px rgba(0,0,0,.45);user-select:text';
    document.body.appendChild(root);
  }
  const snap = lastSnap;
  const stalled = currentStall !== null;
  root.style.borderColor = stalled ? '#ff5d5d' : 'rgba(255,255,255,.18)';
  root.replaceChildren();

  const chip = document.createElement('div');
  chip.style.cssText = 'padding:4px 9px;cursor:pointer;white-space:nowrap';
  // Count what the view is actually waiting on (not background housekeeping,
  // and not the `tile` wrapper that double-counts its own stages).
  const waiting = Object.entries(snap.stages).reduce(
    (n, [stage, st]) => (BACKGROUND_STAGES.has(stage) || stage !== 'tile' ? n : n + st.pending),
    0,
  );
  const dot = stalled ? '#ff5d5d' : waiting > 0 ? '#ffc94d' : '#5fd17a';
  chip.innerHTML = `<span style="color:${dot}">●</span> `;
  chip.append(
    stalled
      ? 'STALLED — click for details'
      : `diag · ${waiting === 0 ? 'idle' : `${waiting} tile${waiting === 1 ? '' : 's'} loading`}${stressRunning ? ' · stress running' : ''}`,
  );
  chip.addEventListener('click', () => {
    expanded = !expanded;
    renderPanel();
  });
  root.appendChild(chip);
  if (!expanded) return;

  const body = document.createElement('div');
  body.style.cssText = 'padding:2px 9px 8px;border-top:1px solid rgba(255,255,255,.12)';
  if (stalled) {
    const why = document.createElement('div');
    why.style.cssText = 'color:#ff8a8a;margin:5px 0;white-space:normal';
    why.textContent = currentStall;
    body.appendChild(why);
  }

  const pre = document.createElement('pre');
  pre.style.cssText = 'margin:5px 0;white-space:pre;overflow:auto;max-height:38vh';
  const lines: string[] = ['stage             pending  oldest      ok  fail  abort'];
  for (const [stage, s] of Object.entries(snap.stages)) {
    lines.push(
      stage.padEnd(17) +
        String(s.pending).padStart(8) +
        (s.pending > 0 ? `${(s.oldestPendingMs / 1000).toFixed(1)}s` : '-').padStart(8) +
        String(s.ok).padStart(8) +
        String(s.failed).padStart(6) +
        String(s.aborted).padStart(7),
    );
  }
  for (const v of viewerGauges(snap)) {
    const sum = (k: 'resident' | 'loading' | 'orphan'): number =>
      v.visiblePerBand.reduce((n, b) => n + b[k], 0);
    lines.push(
      '',
      `view  level ${v.level} (floor ${v.floorLevel})  last frame ${
        v.msSinceLastFrame === null ? '-' : `${(v.msSinceLastFrame / 1000).toFixed(1)}s ago`
      }${v.contextLost ? '  CONTEXT LOST' : ''}`,
      `tiles on screen: ${sum('resident')} shown, ${sum('loading')} loading, ${sum('orphan')} missing+idle`,
    );
  }
  const recent = snap.events.slice(-6);
  if (recent.length > 0) {
    lines.push('', 'recent events:');
    for (const e of recent) lines.push(`  ${(e.t / 1000).toFixed(1)}s ${e.kind} ${e.detail}`.slice(0, 110));
  }
  pre.textContent = lines.join('\n');
  body.appendChild(pre);

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
  const report = (): string => JSON.stringify(buildReport(currentStall ?? 'manual report'), null, 1);
  row.append(
    button('Copy report', (b) => void copy(report(), b)),
    button('Download', () => download(report(), 'fitsgl-diagnostics.json')),
    stressRunning
      ? button('Stop stress test', () => stopStress())
      : button('Run stress test', () => void stress().catch((e: unknown) => console.error(e))),
  );
  const saved = savedReport();
  if (saved !== null) {
    row.append(
      button('Copy last saved stall', (b) => void copy(saved, b)),
      button('Clear saved', () => {
        try {
          window.localStorage.removeItem(STORAGE_KEY);
        } catch {
          /* ignore */
        }
        renderPanel();
      }),
    );
  }
  body.appendChild(row);
  root.appendChild(body);
}

// ---- watchdog --------------------------------------------------------------

function tick(): void {
  // A hidden tab gets no animation frames and throttled timers — not a stall.
  if (document.hidden) return;
  const snap = diagnosticsSnapshot(STALL_MS);
  lastSnap = snap;
  const reason = stallReason(snap);
  if (reason !== null && currentStall === null) {
    stallCount++;
    noteDiagEvent('stall-detected', reason);
    const report = buildReport(reason);
    console.warn(`[fitsgl] viewer stalled: ${reason}\nFull report: window.__fitsgl.report()`, report);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(report, null, 1));
    } catch {
      /* storage unavailable — the console copy stands */
    }
    expanded = true; // surface it; no DevTools needed
  } else if (reason === null && currentStall !== null) {
    noteDiagEvent('stall-cleared', currentStall);
  }
  currentStall = reason;
  renderPanel();
}

declare global {
  interface Window {
    __fitsgl?: {
      snapshot: () => DiagnosticsSnapshot;
      report: () => StallReport;
      lastStall: () => unknown;
      stress: (options?: StressOptions) => Promise<StallReport | null>;
      stopStress: () => void;
      stallCount: () => number;
      showPanel: () => void;
    };
  }
}

/**
 * Start the watchdog (always) and the on-screen panel (when `showPanel`). Call
 * once, before the app renders, so the startup stages are observed too.
 */
export function installDiagnostics(showPanel: boolean): void {
  panelEnabled = showPanel;
  window.addEventListener('error', (e) => noteDiagEvent('window-error', e.message));
  window.addEventListener('unhandledrejection', (e) =>
    noteDiagEvent('unhandled-rejection', e.reason instanceof Error ? e.reason.message : String(e.reason)),
  );
  window.addEventListener('offline', () => noteDiagEvent('offline'));
  window.addEventListener('online', () => noteDiagEvent('online'));
  document.addEventListener('visibilitychange', () =>
    noteDiagEvent('visibility', document.hidden ? 'hidden' : 'visible'),
  );

  // Main-thread hitch detector: a timer that fires far behind schedule means the
  // page itself was blocked (long task / GC), which looks like a freeze too.
  let last = performance.now();
  setInterval(() => {
    const t = performance.now();
    const late = t - last - POLL_MS;
    last = t;
    if (late > 1_500 && !document.hidden) noteDiagEvent('main-thread-blocked', `${Math.round(late)}ms`);
    tick();
  }, POLL_MS);

  window.__fitsgl = {
    snapshot: () => diagnosticsSnapshot(STALL_MS),
    report: () => buildReport(currentStall ?? 'manual report'),
    lastStall: () => {
      const s = savedReport();
      return s === null ? null : (JSON.parse(s) as unknown);
    },
    stress,
    stopStress,
    stallCount: () => stallCount,
    showPanel: () => {
      panelEnabled = true;
      tick();
    },
  };
}
