/**
 * React surface for the pipeline diagnostics:
 *
 *  - `useTileLoadProgress()` / `<TileLoadingBar>` — the clean version: a slim
 *    progress bar that shows how much of the current view is on screen at full
 *    resolution, and disappears when it all is.
 *  - `useDiagnostics()` / `<DiagnosticsPanel>` — the detailed version: a small
 *    chip that expands into the per-stage pipeline table, turns red and opens
 *    itself when the viewer stalls, and offers Copy / Download of a full report.
 *
 * Both read the page-wide flight recorder, so they work anywhere on the page —
 * inside `<FitsExplorer>`, next to a bare `<FitsViewer>`, or at the app root
 * (where the panel also covers a hang on the loading screen). Inline-styled and
 * dependency-free so they can be dropped into any host chrome.
 */

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  buildDiagnosticsReport,
  clearLastStallReport,
  currentDiagnostics,
  lastStallReport,
  subscribeDiagnostics,
  type DiagnosticsState,
  type TileLoadProgress,
} from '../diagnostics-watch.js';

/** Live diagnostics state (snapshot + stall reason + load progress), ~5 Hz. */
export function useDiagnostics(): DiagnosticsState {
  const [state, setState] = useState<DiagnosticsState>(() => currentDiagnostics());
  useEffect(() => subscribeDiagnostics(setState), []);
  return state;
}

/**
 * Load progress of the current view — re-renders only when the numbers change
 * (not on every poll). `null` until a viewer is mounted.
 */
export function useTileLoadProgress(): TileLoadProgress | null {
  const [progress, setProgress] = useState<TileLoadProgress | null>(
    () => currentDiagnostics().progress,
  );
  useEffect(
    () =>
      subscribeDiagnostics(({ progress: next }) => {
        setProgress((prev) =>
          prev?.loaded === next?.loaded && prev?.needed === next?.needed ? prev : next,
        );
      }),
    [],
  );
  return progress;
}

export interface TileLoadingBarProps {
  /** Bar colour (default: a warm amber). */
  color?: string;
  /** Bar thickness in px (default 2). */
  height?: number;
  /**
   * Don't show the bar for loads shorter than this (ms, default 250), so quick
   * cache-served views don't flicker it.
   */
  delayMs?: number;
  className?: string;
  /** Merged over the default placement (absolute, along the top edge of the parent). */
  style?: CSSProperties;
}

/**
 * A slim progress bar for tile loading. Place it inside a positioned container
 * (it pins to the container's top edge by default). Invisible when the view is
 * fully loaded; `aria-hidden` then, a `progressbar` while loading.
 */
export function TileLoadingBar(props: TileLoadingBarProps): JSX.Element {
  const progress = useTileLoadProgress();
  const loading = progress?.loading ?? false;
  const delayMs = props.delayMs ?? 250;
  // Show only once a load has lasted `delayMs`; hide as soon as it completes.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!loading) {
      setVisible(false);
      return;
    }
    const t = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(t);
  }, [loading, delayMs]);
  // Never let the bar run backwards within one load (a pan adds needed tiles,
  // which would otherwise make it jump back); reset when the load ends.
  const high = useRef(0);
  const fraction = progress?.fraction ?? 1;
  high.current = loading ? Math.max(high.current, fraction) : 0;
  const shown = loading ? Math.max(high.current, 0.04) : 1;

  const height = props.height ?? 2;
  return (
    <div
      className={props.className}
      role={visible ? 'progressbar' : undefined}
      aria-hidden={visible ? undefined : true}
      aria-label={visible ? 'Loading image tiles' : undefined}
      aria-valuemin={visible ? 0 : undefined}
      aria-valuemax={visible ? 100 : undefined}
      aria-valuenow={visible ? Math.round(shown * 100) : undefined}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height,
        zIndex: 4,
        pointerEvents: 'none',
        opacity: visible ? 1 : 0,
        transition: 'opacity .25s ease',
        ...props.style,
      }}
    >
      <div
        style={{
          height: '100%',
          width: `${shown * 100}%`,
          background: props.color ?? '#ff9b3d',
          boxShadow: `0 0 6px ${props.color ?? '#ff9b3d'}`,
          transition: visible ? 'width .2s ease-out' : 'none',
        }}
      />
    </div>
  );
}

export interface DiagnosticsPanelProps {
  /** Start expanded (default false: just the chip). */
  defaultOpen?: boolean;
  /** Extra controls rendered after the report buttons (e.g. a stress-test button). */
  actions?: ReactNode;
  /** Short status appended to the chip (e.g. "stress running"). */
  status?: string;
  className?: string;
  /** Merged over the default placement (fixed, bottom-left). */
  style?: CSSProperties;
}

const BUTTON_STYLE: CSSProperties = {
  font: 'inherit',
  color: 'inherit',
  background: 'rgba(255,255,255,.1)',
  border: '1px solid rgba(255,255,255,.25)',
  borderRadius: 4,
  padding: '2px 7px',
  cursor: 'pointer',
};

function download(text: string, name: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5_000);
}

/** A panel button that flashes a confirmation after its action. */
export function DiagnosticsButton(props: {
  children: ReactNode;
  onClick: () => string | void | Promise<string | void>;
}): JSX.Element {
  const [flash, setFlash] = useState<string | null>(null);
  return (
    <button
      type="button"
      style={BUTTON_STYLE}
      onClick={() => {
        void Promise.resolve(props.onClick()).then((msg) => {
          if (typeof msg !== 'string') return;
          setFlash(msg);
          setTimeout(() => setFlash(null), 1_500);
        });
      }}
    >
      {flash ?? props.children}
    </button>
  );
}

async function copyText(text: string): Promise<string> {
  try {
    await navigator.clipboard.writeText(text);
    return 'Copied ✓';
  } catch {
    // Clipboard blocked (permissions / insecure context): fall back to a file.
    download(text, 'fitsgl-diagnostics.json');
    return 'Downloaded ✓';
  }
}

/**
 * The detailed diagnostics panel: a status chip (green idle / yellow loading /
 * red stalled) that expands into the per-stage pipeline table with Copy /
 * Download report. Opens itself on a stall. Fixed bottom-left by default.
 */
export function DiagnosticsPanel(props: DiagnosticsPanelProps): JSX.Element {
  const { snapshot: snap, stall, progress } = useDiagnostics();
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const [, bumpSaved] = useState(0);
  const stalled = stall !== null;
  // Surface a new stall without anyone having to open DevTools.
  useEffect(() => {
    if (stalled) setOpen(true);
  }, [stalled]);

  const waiting = snap.stages.tile?.pending ?? 0;
  const dot = stalled ? '#ff5d5d' : waiting > 0 ? '#ffc94d' : '#5fd17a';
  const chipText = stalled
    ? 'STALLED — click for details'
    : `diag · ${waiting === 0 ? 'idle' : `${waiting} tile${waiting === 1 ? '' : 's'} loading`}` +
      (props.status !== undefined && props.status !== '' ? ` · ${props.status}` : '');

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
  if (progress !== null) {
    lines.push('', `view: ${progress.loaded} of ${progress.needed} tiles on screen at full resolution`);
  }
  const sched = Object.entries(snap.gauges).find(([k]) => k.startsWith('fetch-scheduler#'))?.[1] as
    | { active: number; queued: number; maxConcurrent: number }
    | undefined;
  if (sched !== undefined) {
    lines.push(`network: ${sched.active} of ${sched.maxConcurrent} slots in use, ${sched.queued} waiting in line`);
  }
  const recent = snap.events.slice(-6);
  if (recent.length > 0) {
    lines.push('', 'recent events:');
    for (const e of recent) lines.push(`  ${(e.t / 1000).toFixed(1)}s ${e.kind} ${e.detail}`.slice(0, 110));
  }

  const report = (): string => JSON.stringify(buildDiagnosticsReport(stall ?? 'manual report'), null, 1);
  const saved = open ? lastStallReport() : null;

  return (
    <div
      className={props.className}
      style={{
        position: 'fixed',
        left: 12,
        bottom: 44,
        zIndex: 2147483000,
        maxWidth: 'min(560px, 90vw)',
        font: '11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace',
        color: '#e8e8e8',
        background: 'rgba(16,18,22,.92)',
        border: `1px solid ${stalled ? '#ff5d5d' : 'rgba(255,255,255,.18)'}`,
        borderRadius: 6,
        boxShadow: '0 4px 18px rgba(0,0,0,.45)',
        userSelect: 'text',
        ...props.style,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        style={{ padding: '4px 9px', cursor: 'pointer', whiteSpace: 'nowrap' }}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') setOpen((o) => !o);
        }}
      >
        <span style={{ color: dot }}>●</span> {chipText}
      </div>
      {open && (
        <div style={{ padding: '2px 9px 8px', borderTop: '1px solid rgba(255,255,255,.12)' }}>
          {stalled && (
            <div style={{ color: '#ff8a8a', margin: '5px 0', whiteSpace: 'normal' }}>{stall}</div>
          )}
          <pre style={{ margin: '5px 0', whiteSpace: 'pre', overflow: 'auto', maxHeight: '38vh' }}>
            {lines.join('\n')}
          </pre>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <DiagnosticsButton onClick={() => copyText(report())}>Copy report</DiagnosticsButton>
            <DiagnosticsButton onClick={() => download(report(), 'fitsgl-diagnostics.json')}>
              Download
            </DiagnosticsButton>
            {props.actions}
            {saved !== null && (
              <>
                <DiagnosticsButton onClick={() => copyText(saved)}>Copy last saved stall</DiagnosticsButton>
                <DiagnosticsButton
                  onClick={() => {
                    clearLastStallReport();
                    bumpSaved((n) => n + 1);
                  }}
                >
                  Clear saved
                </DiagnosticsButton>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
