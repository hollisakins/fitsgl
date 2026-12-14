/**
 * Viewer-app diagnostics glue: the stress driver, console hooks, and page-level
 * event capture. The watchdog, report format, and on-screen panel live in
 * `@fitsgl/core` (`subscribeDiagnostics`, `<DiagnosticsPanel>`, `<TileLoadingBar>`).
 *
 *  - `installDiagnostics()` records page-level events (errors, offline, tab
 *    visibility, main-thread hitches) into the core flight recorder, keeps the
 *    stall watchdog running, and exposes everything as `window.__fitsgl`.
 *  - `stress()` replays random pan / zoom / band-switch input through the
 *    viewer's real DOM event handlers until the watchdog trips — the reproducer
 *    (`npm --prefix viewer run stress` drives it in a headless browser).
 */

import {
  buildDiagnosticsReport,
  currentDiagnostics,
  defaultFetchScheduler,
  diagnosticsSnapshot,
  diagnosticsStallCount,
  lastStallReport,
  noteDiagEvent,
  setDiagnosticsReportExtra,
  STALL_MS,
  subscribeDiagnostics,
  type DiagnosticsReport,
  type DiagnosticsSnapshot,
} from '@fitsgl/core';

interface ViewerGauge {
  destroyed: boolean;
  level: number;
  floorLevel: number;
  zoom: number;
  center: [number, number];
  native: [number, number];
}

function viewerGauge(): ViewerGauge | undefined {
  return Object.entries(diagnosticsSnapshot(STALL_MS).gauges)
    .filter(([k, v]) => k.startsWith('viewer#') && typeof v === 'object' && v !== null)
    .map(([, v]) => v as ViewerGauge)
    .find((v) => !v.destroyed);
}

const currentStall = (): string | null => currentDiagnostics().stall;

let stressLog: string[] = [];
const stressListeners = new Set<() => void>();
function notifyStress(): void {
  for (const l of stressListeners) l();
}
/** Whether the stress driver is running, and a way to hear when that changes. */
export const isStressRunning = (): boolean => stressRunning;
export function onStressChange(listener: () => void): () => void {
  stressListeners.add(listener);
  return () => {
    stressListeners.delete(listener);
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

function mainCanvas(): HTMLCanvasElement | null {
  // The tile canvas; the graticule/ruler overlays are separate canvases.
  return document.querySelector<HTMLCanvasElement>('canvas:not(.fgl-grat):not(.fgl-ruler)');
}

/**
 * Drive random pan / zoom / band-switch input through the viewer's real DOM
 * handlers until `minutes` elapse, `stopStress()` is called, or the watchdog
 * reports a stall. Resolves with the stall report, or null if none occurred.
 */
export async function stress(options: StressOptions = {}): Promise<DiagnosticsReport | null> {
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
  notifyStress();

  try {
    while (!stressStop && performance.now() < deadline) {
      const stall = currentStall();
      if (stall !== null) {
        noteDiagEvent('stress-stalled', stall);
        return buildDiagnosticsReport(stall);
      }
      const canvas = mainCanvas();
      if (canvas === null) {
        await sleep(500); // still loading
        continue;
      }
      const rect = canvas.getBoundingClientRect();
      const px = between(rect.left + rect.width * 0.1, rect.right - rect.width * 0.1);
      const py = between(rect.top + rect.height * 0.1, rect.bottom - rect.height * 0.1);
      const v = viewerGauge();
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
    for (let i = 0; i < (STALL_MS + 3_000) / 500 && currentStall() === null; i++) await sleep(500);
    const stall = currentStall();
    if (stall !== null) return buildDiagnosticsReport(stall);
    noteDiagEvent('stress-end', stressStop ? 'stopped' : 'completed without a stall');
    return null;
  } finally {
    stressRunning = false;
    notifyStress();
  }
}

export function stopStress(): void {
  stressStop = true;
}

// ---- install ---------------------------------------------------------------

declare global {
  interface Window {
    __fitsgl?: {
      snapshot: () => DiagnosticsSnapshot;
      report: () => DiagnosticsReport;
      lastStall: () => unknown;
      stress: (options?: StressOptions) => Promise<DiagnosticsReport | null>;
      stopStress: () => void;
      stallCount: () => number;
      /** Tune the page-wide tile-fetch concurrency cap live. */
      setFetchCap: (n: number) => void;
    };
  }
}

/**
 * Call once, before the app renders, so startup is observed too. Keeps the
 * stall watchdog running for the life of the page (console + saved report even
 * when no panel is shown).
 */
export function installDiagnostics(): void {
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
  const HITCH_POLL_MS = 1_000;
  let last = performance.now();
  setInterval(() => {
    const t = performance.now();
    const late = t - last - HITCH_POLL_MS;
    last = t;
    if (late > 1_500 && !document.hidden) noteDiagEvent('main-thread-blocked', `${Math.round(late)}ms`);
  }, HITCH_POLL_MS);

  setDiagnosticsReportExtra(() => ({ stressLog: stressLog.slice(-60) }));
  subscribeDiagnostics(() => undefined); // keep the watchdog alive without a panel

  window.__fitsgl = {
    snapshot: () => diagnosticsSnapshot(STALL_MS),
    report: () => buildDiagnosticsReport(currentStall() ?? 'manual report'),
    lastStall: () => {
      const s = lastStallReport();
      return s === null ? null : (JSON.parse(s) as unknown);
    },
    stress,
    stopStress,
    stallCount: () => diagnosticsStallCount(),
    setFetchCap: (n) => defaultFetchScheduler.setMaxConcurrent(n),
  };
}
