/**
 * `<FitsExplorer>` — the batteries-included React tier: a full-bleed `<FitsViewer>`
 * with floating "glass" chrome over it — a top-centre band rail (field + band/RGB),
 * a left tool rail (pan / ruler / go-to / fit / save PNG / FITS header), a
 * collapsible right dock (Display + Layers panels) and a bottom status pill. A
 * producer's dataset drops in and is interactive out of the box; a custom host that
 * wants its own chrome uses the bare `<FitsViewer>` instead. (Same package, two
 * entry points.)
 *
 * Design split, mirroring the rest of the repo:
 *  - the **dataset is inventory**; RGB role assignment is live *view state* (the
 *    user picks R/G/B on the fly), constrained only for compositing by grid group.
 *  - stretch *mode* and *limits* (black/white points) are driven IMPERATIVELY via
 *    the viewer's escape-hatch handle, not the controlled `config`: a handle drag
 *    is high-frequency and must not churn React, and a stretch-mode flip must not
 *    re-auto-stretch away the user's manual points. The controlled `config` thus
 *    carries only bands + view + north-up; `<FitsViewer>` auto-stretches a freshly
 *    switched source, which the explorer reads back (`autoStretch` +
 *    `visibleHistogram`) to seed its handles. Colormap reversal, composite
 *    saturation/temperature and the trilogy weights ride the same imperative path.
 *  - the pure decision logic (grid grouping, config derivation, shared-range and
 *    contrast math) lives in `./explorer-state` so it tests under Node.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  SVGProps,
} from 'react';

import { FitsViewer } from './index.js';
import type { FitsViewerCore, FitsViewerHandle } from './index.js';
// Imported directly (not via ./index.js) to avoid a load-order TDZ — index.tsx
// re-exports this binding *after* the `./explorer` re-export it pulls in here.
import { FitsLoadingField } from './loading-field.js';
import { DiagnosticsPanel, TileLoadingBar } from './diagnostics.js';
import {
  COLORMAP_NAMES,
  STRETCH_MODES,
  MAX_BANDS,
  colormapRGB,
  formatDec,
  formatRA,
  formatSeparation,
  parseCatalogCSV,
  pixToSky,
  skyToPix,
  type BandHistogram,
  type BandWeight,
  type ColormapName,
  type CursorInfo,
  type FitsglConfig,
  type MarkerEvent,
  type MarkerInput,
  type PointerTool,
  type ResolvedMarker,
  type StretchMode,
  type TilePyramidOptions,
  type TrilogyParams,
  type TrilogyStats,
  type ViewerFrameInfo,
} from '../index.js';
import {
  activeBandNames,
  applyContrast,
  bandRailModel,
  defaultExplorerState,
  defaultViewFromConfig,
  deriveViewerConfig,
  enterRgb,
  explorerBandsFromConfig,
  groupBands,
  hasZscalePreset,
  isBandSelectableForRgb,
  isTrilogyComposite,
  leaveTrilogy,
  parseLayoutState,
  planGoTo,
  rainbowAction,
  rgbActiveGroup,
  selectBand,
  serializeLayoutState,
  sharedRange,
  trilogyComposite,
  type BandRailModel,
  type ExplorerBand,
  type ExplorerDefaultView,
  type ExplorerState,
  type LayoutState,
  type PointerToolMode,
} from './explorer-state.js';
import { bandsSignature, viewSignature } from './plan.js';
import { buildShareUrl, decodeShareHash, type ShareState } from './share-url.js';
import { drawGraticule } from './graticule.js';
import { drawRuler, measureRuler, type RulerGeometry } from './ruler.js';

/** Merge a decoded shared view state onto a base explorer state, validating each
 *  field against the loaded bands / known modes so a stale or hostile link can't
 *  produce an invalid state. The camera (`c`) is applied separately, after load. */
function applyShareToState(
  base: ExplorerState,
  u: ShareState,
  bands: ExplorerBand[],
): ExplorerState {
  const hasBand = (n: string | undefined): n is string =>
    n !== undefined && bands.some((b) => b.name === n);
  const next: ExplorerState = { ...base };
  if (u.m === 'single' || u.m === 'rgb') next.mode = u.m;
  if (hasBand(u.b)) next.band = u.b;
  if (u.rgb !== undefined && u.rgb.every(hasBand)) {
    next.rgb = { r: u.rgb[0], g: u.rgb[1], b: u.rgb[2] };
  }
  if (u.s !== undefined && (STRETCH_MODES as readonly string[]).includes(u.s)) {
    next.stretch = u.s as StretchMode;
  }
  const fin = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
  if (
    Array.isArray(u.tp) &&
    u.tp.length === 4 &&
    u.tp.every(fin) &&
    u.tp[0] > 0 && u.tp[0] < 1 &&      // noiselum
    u.tp[1] > 0 && u.tp[1] <= 1 &&     // satpercent (stats tail spans 0.001..1)
    u.tp[2] >= 0 && u.tp[3] >= 0       // noisesig / noisesig0
  ) {
    next.trilogyParams = {
      noiselum: u.tp[0], satpercent: u.tp[1], noisesig: u.tp[2], noisesig0: u.tp[3],
    };
  }
  if (Array.isArray(u.w)) {
    const entries = u.w.filter(
      (e): e is [string, number, number, number] =>
        Array.isArray(e) && e.length === 4 && hasBand(e[0]) && fin(e[1]) && fin(e[2]) && fin(e[3]),
    );
    if (entries.length > 0 && entries.length === u.w.length && entries.length <= MAX_BANDS) {
      const weights: ExplorerState['weights'] = {};
      for (const [name, r, g, b] of entries) weights[name] = [r, g, b];
      next.weights = weights;
      next.weightBands = entries.map((e) => e[0]);
    }
  }
  if (u.cm !== undefined && (COLORMAP_NAMES as readonly string[]).includes(u.cm)) {
    next.colormap = u.cm as ColormapName;
  }
  if (u.cr === 0 || u.cr === 1) next.colormapReversed = u.cr === 1;
  if (fin(u.sat) && u.sat >= 0 && u.sat <= 4) next.saturation = u.sat;
  if (fin(u.temp) && u.temp >= -1 && u.temp <= 1) next.temperature = u.temp;
  if (u.n === 0 || u.n === 1) next.northUp = u.n === 1;
  if (u.g === 0 || u.g === 1) next.graticule = u.g === 1;
  if (
    Array.isArray(u.t) &&
    u.t.length === 2 &&
    u.t.every(fin) &&
    u.t[0] >= 0 && u.t[0] <= 360 &&
    u.t[1] >= -90 && u.t[1] <= 90
  ) {
    next.target = { ra: u.t[0], dec: u.t[1] };
  }
  return next;
}

const CH_COLOR = { r: '#ef4444', g: '#22c55e', b: '#3b82f6' } as const;
type Role = 'r' | 'g' | 'b';
const ROLES: readonly Role[] = ['r', 'g', 'b'];

/** The chrome accent, for the canvas-drawn bits that can't read a CSS token. */
const ACCENT = '#fb923c';

/** Transfer curves offered as Scale chips. `trilogy` is not a chip in RGB mode —
 *  there it is the composite sub-mode toggle (simple | trilogy). */
const SCALE_MODES: readonly StretchMode[] = ['asinh', 'log', 'sqrt', 'linear'];

/** Band-rail `<select>` value for the composite entry (no band may collide with it). */
const RGB_OPTION = '__fgl_rgb__';

/** Global localStorage key for the shell layout chrome (dock open/closed). One
 *  key, shared across datasets — a workspace set up once carries over. */
const LAYOUT_KEY = 'fitsgl:layout';
/** Viewport width at/below which the dock starts collapsed (it overlays the image). */
const NARROW_QUERY = '(max-width: 640px)';

/** Read the persisted layout chrome, tolerating SSR / no-localStorage / quota. */
function readLayoutRaw(): string | null {
  try {
    if (typeof window === 'undefined' || window.localStorage == null) return null;
    return window.localStorage.getItem(LAYOUT_KEY);
  } catch {
    return null;
  }
}

/** One entry of the band rail's optional field dropdown. */
export interface ExplorerField {
  /** Stable key passed back to `onFieldChange`. */
  name: string;
  /** Display label; defaults to `name`. */
  label?: string;
}

export interface FitsExplorerProps {
  /** Turnkey: a producer `FitsglConfig` (e.g. from `loadFitsglConfig`). Supplies
   *  bands + default view + catalog + title; takes precedence over the loose props. */
  config?: FitsglConfig;
  /** The dataset inventory (when not using `config`): bands + pyramids + grid groups. */
  bands?: ExplorerBand[];
  /** The producer's default view (mode, R/G/B or band, stretch, colormap, north-up). */
  defaultView?: ExplorerDefaultView;
  /** Overlay catalog: pre-parsed markers, or a CSV URL the component fetches. */
  catalog?: MarkerInput[] | { url: string };
  /** Dataset label shown in the band rail (overrides `config.dataset.title`). */
  title?: string;
  /**
   * Sibling fields for the band rail's field dropdown (e.g. a collection's fields).
   * With two or more entries and an `onFieldChange`, the rail's title becomes a
   * `<select>`; the host does the actual switch (navigate, or swap `config`).
   */
  fields?: ExplorerField[];
  /** The `fields` entry currently shown (its `name`). */
  field?: string;
  /** Called with a field `name` when the user picks another field. */
  onFieldChange?: (name: string) => void;
  /** Tile-fetch options forwarded to `<FitsViewer>`. */
  tileOptions?: TilePyramidOptions;
  /** GPU texture budget per band, forwarded to `<FitsViewer>`. */
  textureBudget?: number;
  /** Select pyramid levels at device-pixel resolution, forwarded to `<FitsViewer>`. */
  hiDpiLevels?: boolean;
  /** Built-in popup content for the hovered marker, forwarded to `<FitsViewer>`. */
  markerTooltip?: (m: ResolvedMarker) => string | HTMLElement | null;
  /** Marker click handler, forwarded to `<FitsViewer>`. */
  onMarkerClick?: (e: MarkerEvent) => void;
  /** Loading/construction failure (no WebGL2, bad manifest, grid mismatch). */
  onError?: (err: unknown) => void;
  /**
   * Show a slim tile-loading progress bar along the top edge while the current
   * view is still filling in (default true).
   */
  loadingBar?: boolean;
  /**
   * Show the diagnostics panel — a status chip (bottom-left) that expands into
   * the tile-pipeline state and offers a copyable report; it opens itself if the
   * viewer stalls (default false).
   */
  diagnostics?: boolean;
  className?: string;
  style?: CSSProperties;
}

/** Format a pixel value for the status pill: '—' for no-data / not-resident. */
function fmtVal(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e5)) return v.toExponential(2);
  return v.toPrecision(4);
}

/** CSS `linear-gradient` sampled from a colormap's LUT (memoised per name+dir). */
const gradientCache = new Map<string, string>();
function gradientCss(name: ColormapName, reversed: boolean, stops = 12): string {
  const key = `${name}:${reversed ? 'r' : 'f'}`;
  const cached = gradientCache.get(key);
  if (cached !== undefined) return cached;
  const lut = colormapRGB(name);
  const n = lut.length / 3;
  const parts: string[] = [];
  for (let j = 0; j < stops; j++) {
    const t = j / (stops - 1);
    const idx = Math.round((reversed ? 1 - t : t) * (n - 1));
    parts.push(`rgb(${lut[idx * 3]},${lut[idx * 3 + 1]},${lut[idx * 3 + 2]}) ${Math.round(t * 100)}%`);
  }
  const css = `linear-gradient(90deg,${parts.join(',')})`;
  gradientCache.set(key, css);
  return css;
}

/** Reverse a colormap LUT by flipping the order of its RGB triplets. */
function reverseLut(lut: Uint8Array): Uint8Array {
  const n = lut.length / 3;
  const out = new Uint8Array(lut.length);
  for (let i = 0; i < n; i++) {
    const src = (n - 1 - i) * 3;
    out[i * 3] = lut[src];
    out[i * 3 + 1] = lut[src + 1];
    out[i * 3 + 2] = lut[src + 2];
  }
  return out;
}

/** A small toggle "chip" (stretch mode, preset, sub-mode). `on` fills with the accent. */
const chipClass = (on: boolean): string => `fgl-chip${on ? ' on' : ''}`;

const HIST_W = 256;
const HIST_H = 40;

/** Filled-area SVG path for the histogram outline; sqrt-scaled so faint tails show. */
function histPath(counts: ArrayLike<number>): string {
  const n = counts.length;
  if (n === 0) return '';
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, counts[i] ?? 0);
  if (peak <= 0) return `M0,${HIST_H} L${HIST_W},${HIST_H} Z`;
  const dx = HIST_W / n;
  let d = `M0,${HIST_H}`;
  for (let i = 0; i < n; i++) {
    const h = Math.sqrt((counts[i] ?? 0) / peak) * HIST_H;
    const x = i * dx;
    d += ` L${x.toFixed(2)},${(HIST_H - h).toFixed(2)} L${(x + dx).toFixed(2)},${(HIST_H - h).toFixed(2)}`;
  }
  return `${d} L${HIST_W},${HIST_H} Z`;
}

/**
 * The "fine adjust": a band's display histogram with draggable black/white-point
 * handles that live-drive the viewer's stretch. Controlled — the parent holds the
 * `[min, max]` and pushes each change to the GPU imperatively.
 *
 * The handle range is the histogram's `[lo, hi]` domain (a robust wide percentile
 * window), which is where any useful black/white point sits; a value that the
 * auto-stretch or a typed limit placed outside it simply pins a handle to the edge.
 */
function StretchHistogram({
  histo,
  min,
  max,
  color,
  onChange,
}: {
  histo: BandHistogram;
  min: number;
  max: number;
  /** Fill tint (e.g. an RGB channel colour); defaults to the accent. */
  color?: string;
  onChange: (min: number, max: number) => void;
}): JSX.Element {
  const { counts, lo, hi } = histo;
  const span = hi - lo || 1;
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Latest range through a ref so a drag started on one handle reads the other's
  // current value without a stale closure.
  const rangeRef = useRef({ min, max });
  rangeRef.current = { min, max };
  // Tear down an in-flight drag if the control unmounts mid-gesture.
  const dragCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanup.current?.(), []);

  const path = useMemo(() => histPath(counts), [counts]);
  const frac = (v: number): number => Math.min(1, Math.max(0, (v - lo) / span));
  const loPct = frac(min) * 100;
  const hiPct = frac(max) * 100;
  const EPS = span * 1e-3;

  const move = (which: 'lo' | 'hi', v: number): void => {
    const cur = rangeRef.current;
    if (which === 'lo') onChange(Math.min(v, cur.max - EPS), cur.max);
    else onChange(cur.min, Math.max(v, cur.min + EPS));
  };

  const startDrag =
    (which: 'lo' | 'hi') =>
    (e: ReactPointerEvent<HTMLDivElement>): void => {
      e.preventDefault();
      const el = containerRef.current;
      if (el === null) return;
      const onMove = (ev: PointerEvent): void => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0) return;
        const f = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
        move(which, lo + f * span);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        dragCleanup.current = null;
      };
      dragCleanup.current = onUp;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };

  const onKey =
    (which: 'lo' | 'hi') =>
    (e: ReactKeyboardEvent<HTMLDivElement>): void => {
      const dir = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : 0;
      if (dir === 0) return;
      e.preventDefault();
      const step = (span / 200) * (e.shiftKey ? 5 : 1);
      const cur = rangeRef.current;
      move(which, (which === 'lo' ? cur.min : cur.max) + dir * step);
    };

  const handle = (which: 'lo' | 'hi', pct: number, value: number, label: string): JSX.Element => (
    <div
      role="slider"
      aria-label={label}
      aria-valuemin={lo}
      aria-valuemax={hi}
      aria-valuenow={value}
      tabIndex={0}
      className={`fgl-hist-handle ${which}`}
      style={{ left: `${pct}%` }}
      onPointerDown={startDrag(which)}
      onKeyDown={onKey(which)}
    >
      <span className="fgl-hist-line" />
      <span className="fgl-hist-grip" />
    </div>
  );

  return (
    <div ref={containerRef} className="fgl-hist">
      <svg viewBox={`0 0 ${HIST_W} ${HIST_H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
        <path d={path} fill={color ?? 'var(--accent)'} fillOpacity={0.35} />
        {/* Clipped-out regions (below black / above white) dimmed. */}
        <rect className="fgl-hist-clip" x={0} y={0} width={(loPct / 100) * HIST_W} height={HIST_H} />
        <rect
          className="fgl-hist-clip"
          x={(hiPct / 100) * HIST_W}
          y={0}
          width={HIST_W - (hiPct / 100) * HIST_W}
          height={HIST_H}
        />
      </svg>
      {handle('lo', loPct, min, 'Black point')}
      {handle('hi', hiPct, max, 'White point')}
    </div>
  );
}

/** A compact numeric input for a stretch limit: commits on blur/Enter, and re-syncs
 *  to the prop while not being edited (so a handle drag updates the shown value). */
function NumField({
  value,
  onCommit,
  title,
}: {
  value: number;
  onCommit: (v: number) => void;
  title: string;
}): JSX.Element {
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(String(Number(value.toPrecision(5))));
  }, [value, editing]);
  const commit = (): void => {
    const v = Number(text);
    if (text.trim() !== '' && Number.isFinite(v)) onCommit(v);
    setEditing(false);
  };
  return (
    <input
      className="fgl-num"
      type="text"
      inputMode="decimal"
      spellCheck={false}
      title={title}
      aria-label={title}
      value={text}
      onFocus={() => setEditing(true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
    />
  );
}

/** The limits control: histogram + drag handles, with the exact black/white
 *  points typed underneath. Shows a placeholder until a histogram is available. */
function LimitsControl({
  histo,
  value,
  color,
  onChange,
}: {
  histo: BandHistogram | undefined;
  value: { min: number; max: number } | null | undefined;
  color?: string;
  onChange: (min: number, max: number) => void;
}): JSX.Element {
  if (histo === undefined) return <div className="fgl-scanning">scanning data in view…</div>;
  const cur = value ?? { min: histo.lo, max: histo.hi };
  return (
    <div className="fgl-limits">
      <StretchHistogram histo={histo} min={cur.min} max={cur.max} color={color} onChange={onChange} />
      <div className="fgl-limits-vals">
        <NumField value={cur.min} title="Black point" onCommit={(v) => onChange(Math.min(v, cur.max), cur.max)} />
        <span className="fgl-limits-dash">–</span>
        <NumField value={cur.max} title="White point" onCommit={(v) => onChange(cur.min, Math.max(v, cur.min))} />
      </div>
    </div>
  );
}

/** A labelled slider row (contrast / saturation / temperature). Double-click resets to `neutral`. */
function SliderRow({
  label,
  value,
  min,
  max,
  step,
  neutral,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  neutral: number;
  onChange: (v: number) => void;
}): JSX.Element {
  return (
    <label className="fgl-tri-row">
      <span className="fgl-tri-lbl">{label}</span>
      <input
        type="range"
        className="fgl-tri-range"
        min={min}
        max={max}
        step={step}
        value={value}
        title={`${label} (double-click to reset)`}
        onChange={(e) => onChange(Number(e.target.value))}
        onDoubleClick={() => onChange(neutral)}
      />
      <span className="fgl-tri-val">{value.toFixed(2)}</span>
    </label>
  );
}

/** One labelled trilogy knob; `log` maps the slider over `10^value` decades. */
function TriSlider({
  label,
  value,
  min,
  max,
  step,
  log = false,
  fmt,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  log?: boolean;
  fmt: (v: number) => string;
  onChange: (v: number) => void;
}): JSX.Element {
  const sliderVal = log ? Math.log10(value) : value;
  return (
    <label className="fgl-tri-row">
      <span className="fgl-tri-lbl">{label}</span>
      <input
        type="range"
        className="fgl-tri-range"
        min={min}
        max={max}
        step={step}
        value={sliderVal}
        onChange={(e) => {
          const sv = Number(e.target.value);
          onChange(log ? Math.pow(10, sv) : sv);
        }}
      />
      <span className="fgl-tri-val">{fmt(value)}</span>
    </label>
  );
}

/**
 * Trilogy knobs (faithful, color-preserving): noise luminance, saturation
 * percent, and the noise/black sigmas. The black/white points (`x0`/`x2`) and
 * the softening are derived from these + the band's precomputed global stats, so
 * there are no manual limit sliders here — moving a knob re-derives instantly.
 */
export function TrilogyControls({
  params,
  missing,
  onChange,
}: {
  params: TrilogyParams;
  missing: boolean;
  onChange: (patch: Partial<TrilogyParams>) => void;
}): JSX.Element {
  useEffect(ensureStyles, []);
  return (
    <div className="fgl-tri">
      {missing && (
        <div className="fgl-tri-warn">
          No precomputed trilogy stats for these bands — rebuild the dataset for a faithful fit.
        </div>
      )}
      <TriSlider
        label="Noise lum"
        value={params.noiselum}
        min={0.01}
        max={0.8}
        step={0.01}
        fmt={(v) => v.toFixed(2)}
        onChange={(v) => onChange({ noiselum: v })}
      />
      <TriSlider
        label="Saturate %"
        value={params.satpercent}
        min={-3}
        max={0}
        step={0.1}
        log
        fmt={(v) => (v >= 0.01 ? v.toFixed(2) : v.toExponential(0))}
        onChange={(v) => onChange({ satpercent: v })}
      />
      <TriSlider
        label="Noise σ"
        value={params.noisesig}
        min={0}
        max={5}
        step={0.1}
        fmt={(v) => v.toFixed(1)}
        onChange={(v) => onChange({ noisesig: v })}
      />
      <TriSlider
        label="Black σ"
        value={params.noisesig0}
        min={0}
        max={5}
        step={0.1}
        fmt={(v) => v.toFixed(1)}
        onChange={(v) => onChange({ noisesig0: v })}
      />
    </div>
  );
}

/** CSS `rgb(...)` for a band's (R,G,B) weight, so a row's swatch shows its tint. */
function weightSwatch(w: BandWeight): string {
  const c = (x: number): number => Math.round(Math.min(1, Math.max(0, x)) * 255);
  return `rgb(${c(w[0])},${c(w[1])},${c(w[2])})`;
}

/** Clamp a float weight to [0,1]; non-finite collapses to 0. */
const clamp01 = (v: number): number => (Number.isFinite(v) ? (v < 0 ? 0 : v > 1 ? 1 : v) : 0);
/** A [0,1] weight as its displayed integer percent 0..100 (tolerant of un-snapped Rainbow values). */
const pctOf = (v: number): number => Math.round(clamp01(v) * 100);
/** Snap a raw float to the 1% grid so the displayed integer percent is always exact. */
const snap01 = (v: number): number => Math.round(clamp01(v) * 100) / 100;

/**
 * `Knob` — a compact audio-plugin-style rotary control for a [0,1] weight.
 *
 * Vertical drag (up = increase) over ~170px spans the full range; an SVG 270°
 * gauge arc (gap at the bottom) fills clockwise in the channel color with a
 * pointer notch at the current angle, and the integer percent (0..100) sits in
 * the center. Drag and keys snap to 1% so the shown integer is exact;
 * externally-set continuous values (e.g. Rainbow) still render via `Math.round`
 * and fill the arc proportionally. Fully controlled — no internal value state —
 * so an external write (Rainbow) is reflected immediately and exactly.
 */
export function Knob({
  value,
  color,
  label,
  onChange,
}: {
  value: number;
  color: string;
  label: string;
  onChange: (next: number) => void;
}): JSX.Element {
  useEffect(ensureStyles, []);
  const SIZE = 30;
  const STROKE = 3.5;
  const RADIUS = (SIZE - STROKE) / 2;
  const CENTER = SIZE / 2;
  const START_DEG = 225; // lower-left, measured clockwise from 12 o'clock
  const SWEEP_DEG = 270; // 90° dead-zone gap at the bottom
  const TRAVEL_PX = 170; // vertical px spanning the full 0..1 range
  const STEP = 0.01;

  // Drag origin: start clientY + start value + last emitted snapped value.
  const drag = useRef<{ y: number; v: number; last: number } | null>(null);

  const frac = clamp01(value); // arc fill fraction, tolerant of un-snapped input
  const percent = pctOf(value);

  const polar = useCallback(
    (deg: number): [number, number] => {
      const a = ((deg - 90) * Math.PI) / 180;
      return [CENTER + RADIUS * Math.cos(a), CENTER + RADIUS * Math.sin(a)];
    },
    [CENTER, RADIUS],
  );

  const arcPath = useCallback(
    (f: number): string => {
      const span = SWEEP_DEG * Math.max(f, 0.0001);
      const [x0, y0] = polar(START_DEG);
      const [x1, y1] = polar(START_DEG + span);
      const large = span > 180 ? 1 : 0;
      return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${RADIUS} ${RADIUS} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
    },
    [polar, RADIUS],
  );

  const trackPath = arcPath(1);
  const fillPath = arcPath(frac);
  const [nx, ny] = polar(START_DEG + SWEEP_DEG * frac);

  // Emit a raw float, snapped to 1%; dedupe within a drag to cut React churn.
  const emit = useCallback(
    (raw: number): void => {
      const next = snap01(raw);
      const d = drag.current;
      if (d !== null) {
        if (next === d.last) return;
        d.last = next;
      }
      onChange(next);
    },
    [onChange],
  );

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>): void => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus(); // leave it keyboard-focused for immediate Arrow nudging
      drag.current = { y: e.clientY, v: clamp01(value), last: snap01(value) };
    },
    [value],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>): void => {
      const d = drag.current;
      if (d === null) return;
      const dy = d.y - e.clientY; // up is positive
      const gain = e.shiftKey ? TRAVEL_PX * 4 : TRAVEL_PX; // Shift = 4x fine trim
      emit(d.v + dy / gain);
    },
    [emit],
  );

  const endDrag = useCallback((e: ReactPointerEvent<SVGSVGElement>): void => {
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<SVGSVGElement>): void => {
      const coarse = e.shiftKey ? 0.05 : STEP;
      let next: number;
      switch (e.key) {
        case 'ArrowUp':
        case 'ArrowRight':
          next = value + coarse;
          break;
        case 'ArrowDown':
        case 'ArrowLeft':
          next = value - coarse;
          break;
        case 'PageUp':
          next = value + 0.1;
          break;
        case 'PageDown':
          next = value - 0.1;
          break;
        case 'Home':
          next = 0;
          break;
        case 'End':
          next = 1;
          break;
        default:
          return;
      }
      e.preventDefault();
      onChange(snap01(next));
    },
    [value, onChange],
  );

  return (
    <svg
      className="fgl-knob"
      width={SIZE}
      height={SIZE}
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={`${percent}%`}
      style={{ '--knob-color': color } as CSSProperties}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
    >
      <circle className="fgl-knob-well" cx={CENTER} cy={CENTER} r={RADIUS} />
      <path className="fgl-knob-track" d={trackPath} strokeWidth={STROKE} />
      {frac > 0 ? <path className="fgl-knob-fill" d={fillPath} strokeWidth={STROKE} /> : null}
      <circle className="fgl-knob-notch" cx={nx.toFixed(2)} cy={ny.toFixed(2)} r={1.6} />
      <text className="fgl-knob-num" x={CENTER} y={CENTER} dominantBaseline="central" textAnchor="middle">
        {percent}
      </text>
    </svg>
  );
}

/**
 * Faithful-trilogy weight matrix: the co-gridded bands of the active group, each
 * with three rotary `Knob`s (its R/G/B contribution), plus a "rainbow" button that
 * orders the bands by wavelength and spreads them blue→red. Edits are
 * materialized into `weights`/`weightBands` via `onApply` (the pure composite the
 * parent derives the multiband view from).
 *
 * `collapsible` starts the matrix MINIMIZED — only the participating bands show —
 * with a +/− button that expands it to the whole group and reveals the
 * participation checkboxes. Without it every band and checkbox is always shown.
 */
export function TrilogyWeightMatrix({
  bands,
  state,
  onApply,
  onRainbow,
  collapsible = false,
}: {
  bands: ExplorerBand[];
  state: ExplorerState;
  onApply: (entries: Array<{ band: string; weight: BandWeight }>) => void;
  onRainbow: () => void;
  collapsible?: boolean;
}): JSX.Element {
  useEffect(ensureStyles, []);
  const [expanded, setExpanded] = useState(false);
  const showAll = !collapsible || expanded;

  const activeGroup = rgbActiveGroup(bands, state.rgb);
  const rows = groupBands(bands, activeGroup);
  const comp = new Map(trilogyComposite(state).map((e) => [e.band, e.weight] as const));
  const atCap = comp.size >= MAX_BANDS;
  const visible = showAll ? rows : rows.filter((b) => comp.has(b.name));
  const hiddenCount = rows.length - visible.length;

  const toggle = (name: string): void => {
    const cur = trilogyComposite(state);
    const has = cur.some((e) => e.band === name);
    if (!has && cur.length >= MAX_BANDS) return; // cap: the checkbox is disabled anyway
    onApply(
      has
        ? cur.filter((e) => e.band !== name)
        : [...cur, { band: name, weight: state.weights[name] ?? ([1, 1, 1] as BandWeight) }],
    );
  };

  const editWeight = (name: string, ch: 0 | 1 | 2, value: number): void => {
    const v = clamp01(value);
    const cur = trilogyComposite(state);
    const idx = cur.findIndex((e) => e.band === name);
    const prev = idx >= 0 ? cur[idx]!.weight : state.weights[name] ?? ([0, 0, 0] as BandWeight);
    const w: BandWeight = ch === 0 ? [v, prev[1], prev[2]] : ch === 1 ? [prev[0], v, prev[2]] : [prev[0], prev[1], v];
    if (idx < 0 && atCap) return; // editing would add past the cap
    onApply(idx >= 0 ? cur.map((e, i) => (i === idx ? { band: name, weight: w } : e)) : [...cur, { band: name, weight: w }]);
  };

  return (
    <div className="fgl-wmx">
      <div className="fgl-wmx-head">
        <span className="fgl-cap">Weights</span>
        <div className="fgl-wmx-actions">
          <button
            type="button"
            className="fgl-chip"
            title="Spread the group's bands blue→red across B→R"
            onClick={onRainbow}
          >
            ✦ rainbow
          </button>
          {collapsible && (hiddenCount > 0 || expanded) && (
            <button
              type="button"
              className={chipClass(expanded)}
              aria-expanded={expanded}
              aria-label={expanded ? 'Show active bands only' : 'Show all bands'}
              title={expanded ? 'Show active bands only' : `Show all bands (${hiddenCount} hidden)`}
              onClick={() => setExpanded((x) => !x)}
            >
              {expanded ? '−' : '+'}
            </button>
          )}
        </div>
      </div>

      {/* Column header aligned with the knob triplets. */}
      <div className="fgl-wmx-cols">
        {ROLES.map((c) => (
          <span key={c} style={{ color: CH_COLOR[c] }}>
            {c.toUpperCase()}
          </span>
        ))}
      </div>

      {visible.map((b) => {
        const on = comp.has(b.name);
        const w = comp.get(b.name) ?? ([0, 0, 0] as BandWeight);
        const label = b.label ?? b.name;
        return (
          <div key={b.name} className={`fgl-wrow${on ? '' : ' off'}`}>
            {showAll && (
              <input
                type="checkbox"
                className="fgl-wchk"
                checked={on}
                disabled={!on && atCap}
                aria-label={`include ${label}`}
                title={!on && atCap ? `Composite is capped at ${MAX_BANDS} bands` : undefined}
                onChange={() => toggle(b.name)}
              />
            )}
            <span className="fgl-wlbl">
              <span className="fgl-wswatch" style={{ background: weightSwatch(w) }} />
              <span className="fgl-wname">{label}</span>
            </span>
            <span className="fgl-wknobs">
              {([0, 1, 2] as const).map((ch) => (
                <Knob
                  key={ch}
                  value={w[ch]}
                  color={CH_COLOR[ROLES[ch]!]}
                  label={`${label} ${'RGB'[ch]} weight`}
                  onChange={(next) => editWeight(b.name, ch, next)}
                />
              ))}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The decorative on/off knob shared by the toggle rows (Layers toggles, the
 *  colormap "reverse"). Presentational only — the wrapping `<button>` owns the
 *  click + aria, so it never nests interactive elements. */
function SwitchVisual({ on }: { on: boolean }): JSX.Element {
  return <span className={`fgl-switch${on ? ' on' : ''}`} aria-hidden="true" />;
}

/**
 * The colormap picker: a dropdown (not a swatch row) whose trigger and every
 * option render the actual colormap as a gradient bar, with a "reverse" toggle
 * inside the popover.
 */
function ColormapControl({
  value,
  reversed,
  onChange,
  onToggleReverse,
}: {
  value: ColormapName;
  reversed: boolean;
  onChange: (name: ColormapName) => void;
  onToggleReverse: (reversed: boolean) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="fgl-cmap">
      <button
        type="button"
        className="fgl-inset fgl-cmap-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Colormap: ${value}${reversed ? ' (reversed)' : ''}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="fgl-cmap-bar" style={{ background: gradientCss(value, reversed) }} aria-hidden="true" />
        <span className="fgl-cmap-name">
          {value}
          {reversed ? ' ⟲' : ''}
        </span>
        <span className="fgl-cmap-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <div role="listbox" className="fgl-cmap-pop">
          {/* Reverse toggle (applies to the selected colormap). */}
          <button
            type="button"
            role="switch"
            aria-checked={reversed}
            className="fgl-cmap-rev"
            onClick={() => onToggleReverse(!reversed)}
          >
            <span>Reverse</span>
            <SwitchVisual on={reversed} />
          </button>
          <div className="fgl-cmap-sep" />
          {COLORMAP_NAMES.map((name) => (
            <button
              key={name}
              type="button"
              role="option"
              aria-selected={name === value}
              className={`fgl-cmap-opt${name === value ? ' on' : ''}`}
              onClick={() => {
                onChange(name);
                setOpen(false);
              }}
            >
              <span className="fgl-cmap-bar" style={{ background: gradientCss(name, reversed) }} aria-hidden="true" />
              <span className="fgl-cmap-optname">{name}</span>
              <span className="fgl-cmap-check">{name === value ? '✓' : ''}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A labelled on/off row (Layers toggles). A real `role="switch"` button so it is
 *  keyboard-reachable + announced; `disabled` dims it and blocks the toggle. */
function ToggleRow({
  label,
  hint,
  on,
  disabled,
  onToggle,
}: {
  label: string;
  hint?: string;
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled === true}
      className={`fgl-tg${on ? ' on' : ''}`}
      onClick={onToggle}
    >
      <span>
        {label}
        {hint !== undefined && <span className="fgl-tg-hint">{hint}</span>}
      </span>
      <SwitchVisual on={on} />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Floating chrome: left tool rail, top band rail. All inline zero-dep SVG (same
// approach as `Knob`); no component library, no new deps.
// ---------------------------------------------------------------------------

/** Shared attributes for the 16px line icons (stroke = currentColor). */
const ICON: SVGProps<SVGSVGElement> = {
  width: 16,
  height: 16,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  focusable: false,
};
const IconPan = (): JSX.Element => (
  <svg {...ICON}>
    <path d="M8 1.5v13M1.5 8h13" />
    <path d="M8 1.5 6 3.5M8 1.5l2 2M8 14.5l-2-2M8 14.5l2-2M1.5 8l2-2M1.5 8l2 2M14.5 8l-2-2M14.5 8l-2 2" />
  </svg>
);
const IconRuler = (): JSX.Element => (
  <svg {...ICON}>
    <g transform="rotate(45 8 8)">
      <rect x="1.5" y="6" width="13" height="4" rx="0.6" />
      <path d="M4 6v1.6M6.5 6v2.2M9 6v1.6M11.5 6v2.2" />
    </g>
  </svg>
);
const IconTarget = (): JSX.Element => (
  <svg {...ICON}>
    <circle cx="8" cy="8" r="3.2" />
    <path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3" />
  </svg>
);
const IconFit = (): JSX.Element => (
  <svg {...ICON}>
    <path d="M2.5 5.5v-3h3M13.5 5.5v-3h-3M2.5 10.5v3h3M13.5 10.5v3h-3" />
  </svg>
);
const IconImage = (): JSX.Element => (
  <svg {...ICON}>
    <rect x="2" y="3" width="12" height="10" rx="1.2" />
    <circle cx="5.6" cy="6.4" r="1.1" />
    <path d="M2.5 12.5 6.5 8.5l2.4 2.4 2.2-2.2 3 3" />
  </svg>
);
const IconHeader = (): JSX.Element => (
  <svg {...ICON}>
    <path d="M3 3.5h10M3 6.5h10M3 9.5h7M3 12.5h4" />
  </svg>
);

/** One tool-rail button — a cursor mode (mutually exclusive, `on`) or an action. */
function ToolButton({
  on,
  label,
  shortcut,
  onClick,
  children,
}: {
  on?: boolean;
  label: string;
  shortcut?: string;
  onClick: () => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <button
      type="button"
      className={`fgl-tool${on === true ? ' on' : ''}`}
      title={shortcut === undefined ? label : `${label}  ·  ${shortcut}`}
      aria-label={label}
      aria-pressed={on}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** Left tool rail — a slim glass column docked to the left edge: modal cursor
 *  tools (pan / ruler) above a divider, then the launchers and one-shot actions. */
function ToolRail({
  tool,
  onTool,
  gotoOpen,
  onGoto,
  onFit,
  onSavePng,
  onHeader,
  hasHeader,
}: {
  tool: PointerToolMode;
  onTool: (mode: PointerToolMode) => void;
  gotoOpen: boolean;
  onGoto: () => void;
  onFit: () => void;
  onSavePng: () => void;
  onHeader: () => void;
  hasHeader: boolean;
}): JSX.Element {
  return (
    <div className="fgl-glass fgl-toolrail">
      <ToolButton on={tool === 'pan'} label="Pan" shortcut="Esc" onClick={() => onTool('pan')}>
        <IconPan />
      </ToolButton>
      <ToolButton on={tool === 'ruler'} label="Ruler" shortcut="M" onClick={() => onTool('ruler')}>
        <IconRuler />
      </ToolButton>
      <div className="fgl-toolsep" />
      <ToolButton on={gotoOpen} label="Go to coordinates" shortcut="G" onClick={onGoto}>
        <IconTarget />
      </ToolButton>
      <ToolButton label="Fit to view" onClick={onFit}>
        <IconFit />
      </ToolButton>
      <ToolButton label="Save PNG" onClick={onSavePng}>
        <IconImage />
      </ToolButton>
      {hasHeader && (
        <ToolButton label="FITS header" onClick={onHeader}>
          <IconHeader />
        </ToolButton>
      )}
    </div>
  );
}

/**
 * Band rail — the top-centre glass pill: the field (a dropdown when the host
 * supplies sibling `fields`, else the dataset title) and a band dropdown, nothing
 * else. `RGB` rides as the FIRST option of the band dropdown; picking it enters
 * composite mode (tuned in the Display panel), picking a band drops to single
 * mode on it. Number keys 1–9 pick a band without opening the dropdown.
 */
function BandRail({
  model,
  title,
  fields,
  field,
  onFieldChange,
  onSelect,
}: {
  model: BandRailModel;
  title: string | undefined;
  fields: ExplorerField[] | undefined;
  field: string | undefined;
  onFieldChange: ((name: string) => void) | undefined;
  /** `RGB_OPTION` → composite mode; a band name → single mode on that band. */
  onSelect: (value: string) => void;
}): JSX.Element | null {
  const switchable = fields !== undefined && fields.length > 1 && onFieldChange !== undefined;
  const hasField = switchable || (title !== undefined && title !== '');
  if (!hasField && !model.show) return null;
  const value = model.mode === 'rgb' ? RGB_OPTION : model.chips.find((c) => c.active)?.name ?? '';
  return (
    <div className="fgl-glass fgl-bandrail">
      {switchable ? (
        <select
          className="fgl-inset fgl-mono"
          aria-label="Field"
          value={field ?? ''}
          onChange={(e) => onFieldChange(e.target.value)}
        >
          {fields.map((f) => (
            <option key={f.name} value={f.name}>
              {f.label ?? f.name}
            </option>
          ))}
        </select>
      ) : (
        hasField && <span className="fgl-bandrail-title">{title}</span>
      )}
      {model.show && (
        <>
          {hasField && <span className="fgl-vsep" aria-hidden="true" />}
          <select
            className="fgl-inset fgl-mono"
            aria-label="Band"
            title="Band  ·  keys 1–9"
            value={value}
            onChange={(e) => onSelect(e.target.value)}
          >
            {model.canComposite && <option value={RGB_OPTION}>RGB</option>}
            {model.chips.map((c) => (
              <option key={c.name} value={c.name}>
                {c.label}
              </option>
            ))}
          </select>
        </>
      )}
    </div>
  );
}

/**
 * Seed the panel's histograms from the producer's pre-computed `band.stats`
 * (converted to the viewer's `Float32Array` shape). Bands without a precomputed
 * histogram are omitted — the viewer scans them live on the first frame as before.
 * Pre-seeding means the panel never shows the "scanning…" placeholder for a built
 * dataset, even if the live scan later fails (large/HTTP/NaN-padded mosaics).
 */
function precomputedHistos(bands: readonly ExplorerBand[]): Record<string, BandHistogram> {
  const out: Record<string, BandHistogram> = {};
  for (const b of bands) {
    if (b.histogram !== undefined) {
      out[b.name] = { counts: Float32Array.from(b.histogram.counts), lo: b.histogram.lo, hi: b.histogram.hi };
    }
  }
  return out;
}

/** One-click Limits presets (percentile windows go through the viewer's autostretch). */
type LimitPreset = 'auto' | 'zscale' | 'minmax' | 'p995';
const PRESET_PCTL: Record<Exclude<LimitPreset, 'zscale'>, [number | undefined, number | undefined]> = {
  auto: [undefined, undefined],
  minmax: [0, 1],
  p995: [0.0025, 0.9975],
};

export function FitsExplorer(props: FitsExplorerProps): JSX.Element {
  const handle = useRef<FitsViewerHandle>(null);
  const getViewer = useCallback((): FitsViewerCore | null => handle.current?.getViewer() ?? null, []);

  // Accept either the turnkey `config` (a FitsglConfig) or the loose
  // `bands`/`defaultView`/`catalog`/`title` props; `config` wins when present.
  const bands = useMemo<ExplorerBand[]>(
    () => (props.config !== undefined ? explorerBandsFromConfig(props.config) : props.bands ?? []),
    [props.config, props.bands],
  );
  const initialView = useMemo<ExplorerDefaultView | undefined>(
    () => (props.config !== undefined ? defaultViewFromConfig(props.config) : props.defaultView),
    [props.config, props.defaultView],
  );
  const catalogSource = useMemo<MarkerInput[] | { url: string } | undefined>(
    () =>
      props.config?.dataset.catalog !== undefined
        ? { url: props.config.dataset.catalog.url }
        : props.catalog,
    [props.config, props.catalog],
  );
  const title = props.title ?? props.config?.dataset.title;

  // A shared view link (#v=...) read ONCE at mount: it seeds the initial display
  // state below and (its camera) is applied after the first frame. The URL is never
  // written on pan/zoom — only on an explicit "Copy view link" (see the context menu).
  const urlState = useMemo<ShareState | null>(
    () => (typeof window !== 'undefined' ? decodeShareHash(window.location.hash) : null),
    [],
  );

  const [state, setState] = useState<ExplorerState>(() => {
    const base = defaultExplorerState(bands, initialView);
    return urlState !== null ? applyShareToState(base, urlState, bands) : base;
  });
  // Shell chrome (dock open/closed), persisted globally; the view state above is
  // never persisted (that stays the on-demand share link's job).
  const [layout, setLayout] = useState<LayoutState>(() => parseLayoutState(readLayoutRaw()));
  // On a narrow viewport the dock overlays most of the image, so it starts
  // collapsed there and its open state is transient (not the persisted one).
  const [narrow, setNarrow] = useState(false);
  const [narrowOpen, setNarrowOpen] = useState(false);
  const [readyTick, setReadyTick] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; sky: { ra: number; dec: number } | null } | null>(null);
  const [headerOpen, setHeaderOpen] = useState(false);
  // The decorative boot overlay: shown until the first frame draws, replayed when
  // the band set reloads (a band change tears down the viewer + refetches pyramids,
  // so the canvas goes blank), and dismissed on a load error so it never sticks.
  const [loading, setLoading] = useState(true);
  // Cursor + zoom readouts update on every pointer-move / zoom frame. They are
  // deliberately NOT React state here: routing them through the explorer's state
  // re-rendered the entire control surface per animation frame during interaction,
  // stealing main-thread time from the render loop. Instead they live in a
  // mutable store and only the `<StatusPill>` leaf subscribes (same reasoning
  // as the imperative stretch handles — see the header comment).
  const readoutRef = useRef<ReadoutStore | null>(null);
  if (readoutRef.current === null) readoutRef.current = createReadoutStore();
  const readout = readoutRef.current;
  const [limits, setLimits] = useState<Record<string, { min: number; max: number }>>({});
  const [histos, setHistos] = useState<Record<string, BandHistogram>>(() => precomputedHistos(bands));
  const [markers, setMarkers] = useState<MarkerInput[]>(Array.isArray(catalogSource) ? catalogSource : []);
  // Contrast (single-band + simple RGB): narrows/widens the limits about their
  // midpoint. Transient tuning (not view state): it is a modifier of the limits,
  // which are themselves imperative. `contrastBaseRef` is the contrast=1 baseline
  // it scales from (the single band's range, or the shared RGB range).
  const [contrast, setContrast] = useState(1);
  const contrastBaseRef = useRef<{ min: number; max: number } | null>(null);
  // The floating "go to" box (chrome, not view state — never shared or persisted).
  const [gotoOpen, setGotoOpen] = useState(false);
  // Whether the pinned target landed on the mosaic, read back from the engine (it
  // owns the native bounds). Null when no target is pinned.
  const [targetInside, setTargetInside] = useState<boolean | null>(null);

  // "Go to" a sky position (RA/Dec, any common format): recenter, zoom in to
  // native if currently zoomed out, and PIN the target reticle there so the place
  // stays marked while you pan and zoom around it. The plan is pure
  // (`planGoTo`); this is just the imperative apply + the state write. Reports why
  // it failed so the box can say so. No name resolution — coordinates only.
  const goTo = useCallback((text: string): GoToStatus => {
    const v = handle.current?.getViewer() ?? null;
    const wcs = v?.getWcs() ?? null;
    if (v === null || wcs === null) return 'no-wcs';
    const plan = planGoTo(text, wcs, v.getCameraState().zoom);
    if (plan === null) return 'bad-input';
    v.setCenter(plan.x, plan.y);
    if (plan.zoom !== null) v.setZoom(plan.zoom);
    setState((st) => ({ ...st, target: { ra: plan.ra, dec: plan.dec } }));
    return 'ok';
  }, []);
  const clearTarget = useCallback((): void => {
    setState((st) => (st.target === null ? st : { ...st, target: null }));
  }, []);

  useEffect(ensureStyles, []);

  // Re-seed the panel histograms from the producer's pre-computed stats when the band
  // inventory changes (a new config); a live scan still refines on the next frame.
  useEffect(() => {
    setHistos(precomputedHistos(bands));
  }, [bands]);

  // Persist the shell chrome whenever it changes (fail-safe; private mode or quota
  // just means it doesn't stick). The read happens once in the initializer.
  useEffect(() => {
    try {
      if (typeof window === 'undefined' || window.localStorage == null) return;
      window.localStorage.setItem(LAYOUT_KEY, serializeLayoutState(layout));
    } catch {
      /* no-op: storage unavailable */
    }
  }, [layout]);

  // Track the narrow-viewport breakpoint. jsdom lacks matchMedia, so the guard keeps
  // `narrow` false in tests (desktop path) — no behavioural change there.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(NARROW_QUERY);
    const onChange = (): void => {
      setNarrow(mq.matches);
      if (!mq.matches) setNarrowOpen(false);
    };
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Keyboard shortcuts: 1–9 select a band (drops RGB→single for fast blink
  // inspection); M toggles the ruler; G opens the go-to box; Esc returns to pan,
  // clears the pinned target, and closes the go-to box.
  // Suppressed while typing in a field or when a modifier is held. Re-subscribed on
  // a band-inventory change so the number→band map stays current.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
      ) {
        return;
      }
      if (e.key >= '1' && e.key <= '9') {
        const b = bands[e.key.charCodeAt(0) - 49]; // '1' → index 0
        if (b !== undefined) {
          e.preventDefault();
          setState((s) => selectBand(s, b.name));
        }
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        setState((s) => ({ ...s, tool: s.tool === 'ruler' ? 'pan' : 'ruler' }));
      } else if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        setGotoOpen(true);
      } else if (e.key === 'Escape') {
        setState((s) => (s.tool === 'pan' && s.target === null ? s : { ...s, tool: 'pan', target: null }));
        setGotoOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bands]);

  const viewerConfig = useMemo(() => deriveViewerConfig(bands, state), [bands, state]);

  // Replay the boot overlay whenever the band set changes (the only config delta
  // that reloads pyramids + rebuilds the viewer — view/stretch/colormap tweaks are
  // live setters that keep the canvas painted). `onFrame` clears it on the next draw.
  const bandsKey = bandsSignature(viewerConfig);
  useEffect(() => {
    setLoading(true);
  }, [bandsKey]);

  // Fetch a catalog URL into markers (a pre-parsed array is used as-is).
  useEffect(() => {
    const cat = catalogSource;
    if (cat === undefined || Array.isArray(cat)) return;
    let live = true;
    fetch(cat.url)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`catalog ${r.status}`))))
      .then((text) => {
        if (live) setMarkers(parseCatalogCSV(text));
      })
      .catch(() => {
        /* no overlay if the catalog can't be fetched/parsed */
      });
    return () => {
      live = false;
    };
  }, [catalogSource]);

  // Push markers when the overlay is toggled (and re-push after a reload).
  useEffect(() => {
    const h = handle.current;
    if (h === null || readyTick === 0) return;
    if (state.overlay) h.setMarkers(markers);
    else h.clearMarkers();
  }, [state.overlay, markers, readyTick]);

  // Push the pinned target (and re-push after a reload — a band-set change rebuilds
  // the viewer, which starts with no reticle). The engine resolves it against the
  // live WCS, so read back whether it actually landed on the mosaic.
  useEffect(() => {
    const h = handle.current;
    if (h === null || readyTick === 0) return;
    h.setTarget(state.target);
    setTargetInside(state.target === null ? null : h.getTarget()?.insideImage ?? null);
  }, [state.target, readyTick]);

  // The measure tool (ruler): a PointerTool (the Phase 0 seam) that turns a
  // left-drag into a measured line. Endpoints + the derived distance/PA live in the
  // readout store (per-drag high frequency), so only the overlay + status leaf
  // re-render — never the whole control surface. WCS is read live so a band switch
  // mid-session is reflected; without one only the pixel distance is defined.
  const rulerTool = useMemo<PointerTool>(
    () => ({
      cursor: 'crosshair',
      onPointerDown(world) {
        const a = { x: world.x, y: world.y };
        const wcs = getViewer()?.getWcs() ?? null;
        readout.ruler = { a, b: a, dragging: true, ...measureRuler(wcs, a, a) };
        emitReadout(readout);
      },
      onPointerMove(world) {
        const r = readout.ruler;
        if (r === null) return;
        const b = { x: world.x, y: world.y };
        const wcs = getViewer()?.getWcs() ?? null;
        readout.ruler = { a: r.a, b, dragging: true, ...measureRuler(wcs, r.a, b) };
        emitReadout(readout);
      },
      onPointerUp(world) {
        const r = readout.ruler;
        if (r === null) return;
        const b = { x: world.x, y: world.y };
        const wcs = getViewer()?.getWcs() ?? null;
        readout.ruler = { a: r.a, b, dragging: false, ...measureRuler(wcs, r.a, b) };
        emitReadout(readout);
      },
    }),
    [getViewer, readout],
  );

  // Install/clear the tool with the toggle (gated on a ready viewer, like markers).
  // Turning it off also clears any drawn line so re-enabling starts fresh.
  useEffect(() => {
    const h = handle.current;
    if (h === null || readyTick === 0) return;
    const rulerOn = state.tool === 'ruler';
    h.setTool(rulerOn ? rulerTool : null);
    if (!rulerOn && readout.ruler !== null) {
      readout.ruler = null;
      emitReadout(readout);
    }
  }, [state.tool, rulerTool, readyTick, readout]);

  // Apply a shared link's camera once, after the first frame (the construction-time
  // fitToImage has run by then, so this overrides it to the shared sky position).
  const urlCamAppliedRef = useRef(false);
  useEffect(() => {
    if (urlCamAppliedRef.current || readyTick === 0) return;
    const cam = urlState?.c;
    if (cam === undefined) {
      urlCamAppliedRef.current = true;
      return;
    }
    const v = handle.current?.getViewer() ?? null;
    const wcs = v?.getWcs() ?? null;
    if (v === null || wcs === null) return;
    const px = skyToPix(wcs, cam[0], cam[1]);
    if (Number.isFinite(px.x) && Number.isFinite(px.y)) {
      v.setCenter(px.x, px.y);
      if (cam[2] > 0) v.setZoom(cam[2]);
    }
    urlCamAppliedRef.current = true;
  }, [readyTick, urlState]);

  // Stretch MODE is imperative: a flip must not re-auto-stretch the manual limits.
  // Trilogy needs precomputed per-band stats; when an active band lacks them, drive
  // the viewer with a plain `log` curve instead (the UI still shows `trilogy` + the
  // "no precomputed stats" warning, and seed() sets sane limits). Otherwise the
  // mode-3 RGB luminance path would render with its un-solved default (Lsat = 1).
  useEffect(() => {
    const triMissing =
      state.stretch === 'trilogy' &&
      activeBandNames(state).some((n) => bands.find((b) => b.name === n)?.trilogy === undefined);
    getViewer()?.setStretchMode(triMissing ? 'log' : state.stretch);
  }, [state.stretch, state.mode, state.band, state.rgb, state.weightBands, bands, readyTick, getViewer]);

  // Colormap reversal is imperative: the controlled config only carries the
  // colormap *name*, so a reversed palette is pushed as a flipped LUT. This runs
  // after `<FitsViewer>`'s own config effect (child effects commit first), so it
  // wins over the forward palette the config just applied. A plain band flip keeps
  // the viewer-level colormap, so only mode/name/direction/reload re-apply it.
  const reversedAppliedRef = useRef(false);
  useEffect(() => {
    if (state.mode !== 'single' || readyTick === 0) return;
    const v = getViewer();
    if (v === null) return;
    if (state.colormapReversed) {
      v.setColormap(reverseLut(colormapRGB(state.colormap)));
      reversedAppliedRef.current = true;
    } else if (reversedAppliedRef.current) {
      v.setColormap(state.colormap === 'gray' ? null : state.colormap);
      reversedAppliedRef.current = false;
    }
  }, [state.mode, state.colormap, state.colormapReversed, readyTick, getViewer]);

  // Composite saturation is a live viewer uniform (identity for single-band);
  // re-pushed after every viewer (re)ready since a rebuilt viewer starts at 1.
  const saturationAppliedRef = useRef(false);
  useEffect(() => {
    if (readyTick === 0) return;
    const v = getViewer();
    if (v === null) return;
    if (state.saturation !== 1 || saturationAppliedRef.current) {
      v.setSaturation(state.saturation);
      saturationAppliedRef.current = state.saturation !== 1;
    }
  }, [state.saturation, readyTick, getViewer]);

  // Composite temperature: same live-uniform pattern as saturation (identity 0).
  const temperatureAppliedRef = useRef(false);
  useEffect(() => {
    if (readyTick === 0) return;
    const v = getViewer();
    if (v === null) return;
    if (state.temperature !== 0 || temperatureAppliedRef.current) {
      v.setTemperature(state.temperature);
      temperatureAppliedRef.current = state.temperature !== 0;
    }
  }, [state.temperature, readyTick, getViewer]);

  // Seed the limits handles + histograms from the data in view, after the source
  // changes (or a reload). Deferred to the next drawn frame (autoStretch /
  // visibleHistogram need a frame's level+bounds), via `needSeedRef` + onFrame.
  // Keyed on the render-source signature (band set + mode, weights excluded) so a
  // band-set change re-seeds but a pure weight tweak (pushed imperatively) does not.
  const viewSig = viewSignature(viewerConfig.view);
  const needSeedRef = useRef(true);
  useEffect(() => {
    needSeedRef.current = true;
    // A source-identity change (incl. a band switch) invalidates the contrast baseline.
    contrastBaseRef.current = null;
    setContrast(1);
  }, [viewSig, readyTick]);

  // Faithful, color-preserving trilogy from the producer's precomputed global
  // stats — no tile rescan, so it is stable and viewport-independent. Returns
  // false (caller falls back to the percentile auto-stretch) when the viewer mode
  // is mid-switch or a band lacks precomputed stats. Reflects the solved black/
  // white points (x0/x2) back into the limits.
  const applyTrilogyFromStats = useCallback(
    (v: FitsViewerCore): boolean => {
      // The viewer mode for an RGB trilogy view is the faithful weighted composite
      // ('multiband'); single-band trilogy is 'single'. Bail until it has synced.
      const expectedMode = state.mode === 'single' ? 'single' : 'multiband';
      if (v.sourceMode !== expectedMode) return false;
      const names = activeBandNames(state);
      const triStats = names.map((n) => bands.find((b) => b.name === n)?.trilogy);
      if (triStats.some((s) => s === undefined)) return false;
      // Each band stretched by its own levels (faithful trilogy): one stats per band.
      const levels = v.applyTrilogy(
        state.mode === 'single'
          ? (triStats[0] as TrilogyStats)
          : (triStats as TrilogyStats[]),
        state.trilogyParams,
      );
      setLimits((prev) => {
        const next = { ...prev };
        names.forEach((n, i) => {
          next[n] = { min: levels[i].x0, max: levels[i].x2 };
        });
        return next;
      });
      return true;
    },
    [bands, state.mode, state.band, state.rgb, state.weightBands, state.trilogyParams],
  );

  // Re-apply trilogy live when a knob moves (the viewer mode is already settled,
  // so no rescan and no source-switch race — purely the precomputed-stats path).
  useEffect(() => {
    if (state.stretch !== 'trilogy') return;
    const v = getViewer();
    if (v !== null) applyTrilogyFromStats(v);
  }, [state.stretch, state.trilogyParams, readyTick, getViewer, applyTrilogyFromStats]);

  // Push per-band weight edits imperatively (like the limit handles): a weight
  // tweak repaints without rebuilding the source. A change to the *set* of bands
  // goes through `setSource` (the multiband view carries the new weights), so the
  // count can momentarily mismatch mid-rebuild — guarded by the mode + a try/catch.
  useEffect(() => {
    if (!isTrilogyComposite(state)) return;
    const v = getViewer();
    if (v === null || v.sourceMode !== 'multiband') return;
    try {
      v.setBandWeights(trilogyComposite(state).map((e) => e.weight));
    } catch {
      // Band set mid-rebuild; the pending setSource carries the right weights.
    }
  }, [state, readyTick, getViewer]);

  // Simple-RGB shared limits: one [min, max] pushed to all three channels — no
  // independent per-band stretch (that is what keeps a simple composite
  // interpretable; the bands share flux units, so shared cuts are physical).
  const setSharedLimit = useCallback(
    (min: number, max: number): void => {
      const v = getViewer();
      if (v !== null) for (const role of ROLES) v.setChannelStretch(role, min, max);
      setLimits((prev) => ({
        ...prev,
        [state.rgb.r]: { min, max },
        [state.rgb.g]: { min, max },
        [state.rgb.b]: { min, max },
      }));
    },
    [getViewer, state.rgb.r, state.rgb.g, state.rgb.b],
  );

  // Auto-stretch the data in view to a percentile window (fractions 0–1; omit for
  // the viewer default 1–99%), then read the applied range(s) + visible histogram
  // back into the panel. Shared by `seed()` and the one-click Limits presets.
  // `share` (the presets, in RGB) merges the per-channel results to their envelope
  // and pushes that one range to every channel; the seed leaves a fresh source on
  // the viewer's own per-channel auto-stretch until the user touches the limits.
  const applyAutoStretch = useCallback(
    async (pLo?: number, pHi?: number, share = false): Promise<void> => {
      const v = getViewer();
      if (v === null) return;
      const [auto, hist] = await Promise.all([v.autoStretch(pLo, pHi), v.visibleHistogram()]);
      setHistos((prev) => {
        if (hist === null) return prev;
        const next = { ...prev };
        if (hist.mode === 'single') next[state.band] = hist.band;
        else {
          if (hist.r !== null) next[state.rgb.r] = hist.r;
          if (hist.g !== null) next[state.rgb.g] = hist.g;
          if (hist.b !== null) next[state.rgb.b] = hist.b;
        }
        return next;
      });
      if (auto === null) return;
      if (auto.mode === 'single') {
        setLimits((prev) => ({ ...prev, [state.band]: { min: auto.min, max: auto.max } }));
        return;
      }
      const per = ROLES.map((role) => {
        const r = auto[role];
        return r !== null ? { min: r[0], max: r[1] } : undefined;
      });
      if (share) {
        const env = sharedRange(per);
        if (env !== null) setSharedLimit(env.min, env.max);
        return;
      }
      setLimits((prev) => {
        const next = { ...prev };
        ROLES.forEach((role, i) => {
          const r = per[i];
          if (r !== undefined) next[state.rgb[role]] = r;
        });
        return next;
      });
    },
    [getViewer, state.band, state.rgb.r, state.rgb.g, state.rgb.b, setSharedLimit],
  );

  const seed = useCallback(async (): Promise<void> => {
    const v = getViewer();
    if (v === null) return;
    // Trilogy drives its levels from precomputed global stats (no limit handles,
    // hence no histogram readback). Fall through to the percentile auto-stretch
    // only when trilogy could not apply (mode mid-switch / no stats).
    const trilogyApplied = state.stretch === 'trilogy' && applyTrilogyFromStats(v);
    if (!trilogyApplied) await applyAutoStretch();
  }, [getViewer, state.stretch, applyTrilogyFromStats, applyAutoStretch]);

  const onFrame = (info: ViewerFrameInfo): void => {
    // Change-guarded: a pan (level/zoom/northUp all unchanged) doesn't touch the
    // readout at all.
    const prev = readout.frame;
    if (prev === null || prev.level !== info.level || prev.zoom !== info.zoom || prev.northUp !== info.northUp) {
      readout.frame = info;
      emitReadout(readout);
    }
    if (needSeedRef.current) {
      needSeedRef.current = false;
      void seed();
    }
    // First real pixels are on screen — hand off from the placeholder. Guarded so a
    // steady pan/zoom stream doesn't churn state (setState bails on an equal value).
    if (loading) setLoading(false);
  };

  const onCursor = useCallback(
    (info: CursorInfo | null): void => {
      readout.cursor = info;
      emitReadout(readout);
    },
    [readout],
  );

  /** Fine-adjust the single band's black/white point: push to the GPU + store it. */
  const setLimit = (bandName: string, min: number, max: number): void => {
    setLimits((prev) => ({ ...prev, [bandName]: { min, max } }));
    getViewer()?.setStretch(min, max);
  };

  // ---- display-panel handlers -----------------------------------------------
  const bandOf = (name: string): ExplorerBand | undefined => bands.find((b) => b.name === name);
  const labelOf = (name: string): string => bandOf(name)?.label ?? name;
  const single = state.mode === 'single';
  const trilogy = state.stretch === 'trilogy';
  const activeBands = activeBandNames(state);
  const triMissing = activeBands.some((n) => bandOf(n)?.trilogy === undefined);
  /** Whether the weighted trilogy composite can be entered (every channel band
   *  carries precomputed trilogy stats). */
  const hasTrilogy = ROLES.every((role) => bandOf(state.rgb[role])?.trilogy !== undefined);
  const hasZscale = hasZscalePreset(bands, state);

  /** A band's range before the viewer reports one: its histogram domain. */
  const rangeOf = (name: string): { min: number; max: number } | undefined => {
    const lim = limits[name];
    if (lim !== undefined) return lim;
    const h = histos[name];
    return h !== undefined ? { min: h.lo, max: h.hi } : undefined;
  };
  // The one range the simple-RGB control shows: after any shared op all channels
  // agree; before one (a fresh source's auto-stretch) it is their envelope.
  const shared = single ? null : sharedRange(ROLES.map((role) => rangeOf(state.rgb[role])));
  // The shared histogram backdrop: the middle (G) channel is the most
  // representative single band; the handles carry the SHARED range regardless.
  const sharedHisto = histos[state.rgb.g] ?? histos[state.rgb.r] ?? histos[state.rgb.b];

  // Dragging the shared handles establishes a new contrast=1 baseline; the
  // contrast slider then scales the limits about that baseline's midpoint; a
  // preset resets both to the fresh envelope.
  const onSharedLimit = (min: number, max: number): void => {
    contrastBaseRef.current = { min, max };
    setContrast(1);
    setSharedLimit(min, max);
  };
  const onBandLimit = (min: number, max: number): void => {
    contrastBaseRef.current = { min, max };
    setContrast(1);
    setLimit(state.band, min, max);
  };
  const onContrast = (c: number): void => {
    setContrast(c);
    // Latch the baseline on the first move, so successive slider steps scale the
    // SAME range rather than compounding on the already-narrowed one.
    if (contrastBaseRef.current === null) contrastBaseRef.current = single ? (rangeOf(state.band) ?? null) : shared;
    const base = contrastBaseRef.current;
    if (base === null) return;
    const r = applyContrast(base, c);
    if (single) setLimit(state.band, r.min, r.max);
    else setSharedLimit(r.min, r.max);
  };

  // The producer's precomputed whole-image zscale cuts (DS9/IRAF) are instant,
  // stable, and not viewport-dependent (unlike the live percentile auto-stretch).
  const zscaleOf = (name: string): { min: number; max: number } | undefined => {
    const z = bandOf(name)?.zscale;
    return z !== undefined ? { min: z[0], max: z[1] } : undefined;
  };
  const applyPreset = (preset: LimitPreset): void => {
    contrastBaseRef.current = null; // the next contrast change scales the fresh range
    setContrast(1);
    if (preset === 'zscale') {
      if (single) {
        const z = zscaleOf(state.band);
        if (z !== undefined) setLimit(state.band, z.min, z.max);
      } else {
        const env = sharedRange(ROLES.map((role) => zscaleOf(state.rgb[role])));
        if (env !== null) setSharedLimit(env.min, env.max);
      }
      return;
    }
    const [pLo, pHi] = PRESET_PCTL[preset];
    void applyAutoStretch(pLo, pHi, true);
  };

  // Band-rail intent: the band dropdown's RGB entry enters composite mode, a band
  // name drops to single mode on it.
  const onSelectDisplay = (value: string): void =>
    setState((s) => (value === RGB_OPTION ? enterRgb(s) : selectBand(s, value)));
  const setStretch = (mode: StretchMode): void => setState((s) => ({ ...s, stretch: mode }));
  /** Switch between the simple 3-band composite and the weighted trilogy. */
  const setRgbSubMode = (m: 'simple' | 'trilogy'): void =>
    setState((s) => {
      const stretch = m === 'trilogy' ? 'trilogy' : leaveTrilogy(s.stretch);
      return stretch === s.stretch ? s : { ...s, stretch };
    });
  const setTrilogyParams = (patch: Partial<TrilogyParams>): void =>
    setState((s) => ({ ...s, trilogyParams: { ...s.trilogyParams, ...patch } }));

  // Build a shareable link to the CURRENT view on demand (the right-click menu),
  // sky-anchoring the camera so the link survives a rebuild. The URL is never
  // mutated by panning/zooming — only assembled here when the user asks.
  const makeShareUrl = useCallback((): string => {
    const r = (n: number, d: number): number => {
      const f = 10 ** d;
      return Math.round(n * f) / f;
    };
    const s: ShareState = {
      m: state.mode,
      b: state.band,
      rgb: [state.rgb.r, state.rgb.g, state.rgb.b],
      s: state.stretch,
      cm: state.colormap,
      n: state.northUp ? 1 : 0,
      g: state.graticule ? 1 : 0,
    };
    if (state.colormapReversed) s.cr = 1;
    if (state.saturation !== 1) s.sat = r(state.saturation, 3);
    if (state.temperature !== 0) s.temp = r(state.temperature, 3);
    if (state.stretch === 'trilogy') {
      const p = state.trilogyParams;
      s.tp = [r(p.noiselum, 6), r(p.satpercent, 6), r(p.noisesig, 4), r(p.noisesig0, 4)];
      if (state.weightBands.length > 0) {
        s.w = state.weightBands.map((name) => {
          const w = state.weights[name] ?? [0, 0, 0];
          return [name, r(w[0], 4), r(w[1], 4), r(w[2], 4)];
        });
      }
    }
    if (state.target !== null) s.t = [r(state.target.ra, 6), r(state.target.dec, 6)];
    const v = handle.current?.getViewer() ?? null;
    const wcs = v?.getWcs() ?? null;
    const cam = v?.getCameraState() ?? null;
    if (v !== null && wcs !== null && cam !== null) {
      const sky = pixToSky(wcs, cam.centerX, cam.centerY);
      if (Number.isFinite(sky.ra) && Number.isFinite(sky.dec)) {
        s.c = [r(sky.ra, 6), r(sky.dec, 6), r(cam.zoom, 4)];
      }
    }
    return buildShareUrl(window.location.href, s);
  }, [state]);

  // The active band's header.json sidecar lives next to its manifest.json (same
  // dir): derive its URL by swapping the last path segment.
  const headerBand = bandOf(activeBands[0] ?? '');
  const headerUrl = headerBand?.tiles[0]?.replace(/[^/]*$/, 'header.json') ?? null;
  const headerLabel = headerBand?.label ?? headerBand?.name ?? '';

  const containerStyle =
    props.style === undefined ? ROOT_STYLE : { ...ROOT_STYLE, ...props.style };

  // Right-click over the image opens the context menu (copy coordinates / view
  // link). The chrome floats as siblings of the stage, so this only ever fires over
  // the image area. The sky position is the cursor readout at that moment — null
  // without a WCS, in which case the menu offers only the link.
  const onStageContextMenu = (e: ReactMouseEvent): void => {
    e.preventDefault();
    const c = readout.cursor;
    const sky = c !== null && c.ra !== null && c.dec !== null ? { ra: c.ra, dec: c.dec } : null;
    setMenu({ x: e.clientX, y: e.clientY, sky });
  };

  const rail = bandRailModel(bands, state);
  const dockOpen = narrow ? narrowOpen : layout.dockOpen;
  const toggleDock = (): void => {
    if (narrow) setNarrowOpen((o) => !o);
    else setLayout((l) => ({ ...l, dockOpen: !l.dockOpen }));
  };

  const savePng = (): void => {
    const url = handle.current?.exportPNG();
    if (url === null || url === undefined) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(title ?? 'fitsgl').replace(/\s+/g, '_')}.png`;
    a.click();
  };

  // ---- Display panel ---------------------------------------------------------
  // ALL RGB construction lives here (the band rail stays a simple band/RGB switch):
  //  - single: Scale chips + Limits presets/histogram + contrast + colormap dropdown.
  //  - RGB · simple: pick the three channel bands, ONE shared limit range, a
  //    shared transfer curve, plus contrast, saturation and temperature sliders.
  //  - RGB · trilogy: the faithful weighted composite — the per-band weight
  //    matrix (+ rainbow) and the trilogy tuning sliders, levels derived live
  //    from the precomputed per-band stats, plus saturation + temperature (no
  //    contrast: the trilogy knobs already own the levels).
  const scaleModes: StretchMode[] = [...SCALE_MODES];
  // Single-band trilogy stays reachable where the band carries the stats (or a
  // producer default / shared link already selected it).
  if (single && (trilogy || bandOf(state.band)?.trilogy !== undefined)) scaleModes.push('trilogy');

  const scaleRow = (
    <div className="fgl-group">
      <span className="fgl-cap">Scale</span>
      <div className="fgl-chips">
        {scaleModes.map((m) => (
          <button key={m} type="button" className={chipClass(state.stretch === m)} aria-pressed={state.stretch === m} onClick={() => setStretch(m)}>
            {m}
          </button>
        ))}
      </div>
    </div>
  );

  const presetRow = (
    <>
      <span className="fgl-cap">Limits</span>
      <div className="fgl-chips">
        <button type="button" className="fgl-chip" title="Auto-stretch to the data in view" onClick={() => applyPreset('auto')}>
          auto
        </button>
        {hasZscale && (
          <button type="button" className="fgl-chip" title="Whole-image DS9/IRAF zscale cuts" onClick={() => applyPreset('zscale')}>
            zscale
          </button>
        )}
        <button type="button" className="fgl-chip" title="Full data min–max in view" onClick={() => applyPreset('minmax')}>
          minmax
        </button>
        <button type="button" className="fgl-chip" title="0.25–99.75% in view" onClick={() => applyPreset('p995')}>
          99.5%
        </button>
      </div>
    </>
  );

  const contrastSlider = (
    <SliderRow label="Contrast" value={contrast} min={0.25} max={4} step={0.05} neutral={1} onChange={onContrast} />
  );
  // Post-stretch composite colour (both RGB sub-modes; inert for single-band).
  const colorSliders = (
    <>
      <SliderRow
        label="Saturation"
        value={state.saturation}
        min={0}
        max={2}
        step={0.05}
        neutral={1}
        onChange={(v) => setState((s) => ({ ...s, saturation: v }))}
      />
      <SliderRow
        label="Temperature"
        value={state.temperature}
        min={-1}
        max={1}
        step={0.02}
        neutral={0}
        onChange={(v) => setState((s) => ({ ...s, temperature: v }))}
      />
    </>
  );

  const trilogyControls = (
    <TrilogyControls params={state.trilogyParams} missing={triMissing} onChange={setTrilogyParams} />
  );

  const displayPanel = (
    <div className="fgl-section">
      <div className="fgl-section-head">
        <h4 className="fgl-cap">Display</h4>
        <span className="fgl-summary">
          {single ? labelOf(state.band) : trilogy ? 'RGB · trilogy' : 'RGB · simple'}
          {!single && trilogy ? '' : ` · ${state.stretch}`}
        </span>
      </div>

      {/* RGB sub-mode: simple 3-band composite vs faithful weighted trilogy. */}
      {!single && (
        <div className="fgl-chips fgl-chips-fill">
          <button
            type="button"
            className={chipClass(!trilogy)}
            aria-pressed={!trilogy}
            title="Three bands, one shared stretch — easy to read quantitatively"
            onClick={() => setRgbSubMode('simple')}
          >
            simple
          </button>
          <button
            type="button"
            className={chipClass(trilogy)}
            aria-pressed={trilogy}
            disabled={!hasTrilogy && !trilogy}
            title={
              hasTrilogy
                ? 'Weighted multi-band trilogy — the publication-style composite'
                : 'Needs precomputed trilogy stats (rebuild the dataset)'
            }
            onClick={() => setRgbSubMode('trilogy')}
          >
            trilogy
          </button>
        </div>
      )}

      {single ? (
        <>
          {scaleRow}
          {trilogy ? (
            <div className="fgl-group">
              <span className="fgl-cap">Levels</span>
              {trilogyControls}
            </div>
          ) : (
            <div className="fgl-group">
              {presetRow}
              <LimitsControl histo={histos[state.band]} value={limits[state.band]} onChange={onBandLimit} />
              {contrastSlider}
            </div>
          )}
          <div className="fgl-group">
            <span className="fgl-cap">Colormap</span>
            <ColormapControl
              value={state.colormap}
              reversed={state.colormapReversed}
              onChange={(name) => setState((s) => ({ ...s, colormap: name }))}
              onToggleReverse={(reversed) => setState((s) => ({ ...s, colormapReversed: reversed }))}
            />
          </div>
        </>
      ) : trilogy ? (
        <>
          <TrilogyWeightMatrix
            collapsible
            bands={bands}
            state={state}
            onApply={(entries) =>
              setState((s) => {
                const weights = { ...s.weights };
                for (const e of entries) weights[e.band] = e.weight;
                return { ...s, weights, weightBands: entries.map((e) => e.band) };
              })
            }
            onRainbow={() =>
              setState((s) => {
                const patch = rainbowAction(bands, rgbActiveGroup(bands, s.rgb));
                return { ...s, weights: { ...s.weights, ...patch.weights }, weightBands: patch.weightBands };
              })
            }
          />
          {trilogyControls}
          <div className="fgl-group">
            <span className="fgl-cap">Color</span>
            {colorSliders}
          </div>
        </>
      ) : (
        <>
          {/* RGB · simple — 3 channel picks + ONE shared stretch. */}
          <div className="fgl-group">
            <span className="fgl-cap">Channels</span>
            {ROLES.map((role) => (
              <label key={role} className="fgl-chan" title={`${role.toUpperCase()} channel`}>
                <span className="fgl-chan-dot" style={{ background: CH_COLOR[role] }} aria-hidden="true" />
                <select
                  className="fgl-inset fgl-mono"
                  aria-label={`${role.toUpperCase()} channel band`}
                  value={state.rgb[role]}
                  onChange={(e) => {
                    const band = e.target.value;
                    setState((s) => ({ ...s, rgb: { ...s.rgb, [role]: band } }));
                  }}
                >
                  {bands.map((b) => (
                    // RGB requires co-gridded bands — cross-grid filters grey out.
                    <option
                      key={b.name}
                      value={b.name}
                      disabled={state.rgb[role] !== b.name && !isBandSelectableForRgb(b, bands, state.rgb)}
                    >
                      {b.label ?? b.name}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>

          {scaleRow}

          <div className="fgl-group">
            {presetRow}
            <LimitsControl histo={sharedHisto} value={shared} onChange={onSharedLimit} />
          </div>

          <div className="fgl-group">
            <span className="fgl-cap">Color</span>
            {contrastSlider}
            {colorSliders}
          </div>
        </>
      )}
    </div>
  );

  // ---- Layers panel: what is drawn OVER the imagery + the orientation ---------
  const layersPanel = (
    <div className="fgl-section fgl-section-sep">
      <h4 className="fgl-cap">Layers</h4>
      <ToggleRow
        label="Catalog"
        hint={markers.length > 0 ? `(${markers.length})` : undefined}
        on={markers.length > 0 && state.overlay}
        disabled={markers.length === 0}
        onToggle={() => setState((s) => ({ ...s, overlay: !s.overlay }))}
      />
      <ToggleRow
        label="Graticule"
        on={state.graticule}
        onToggle={() => setState((s) => ({ ...s, graticule: !s.graticule }))}
      />
      <ToggleRow
        label="North up"
        on={state.northUp}
        onToggle={() => setState((s) => ({ ...s, northUp: !s.northUp }))}
      />
    </div>
  );

  return (
    <div className={`fgl-explorer${props.className === undefined ? '' : ` ${props.className}`}`} style={containerStyle}>
      {/* The image is the hero: full-bleed, with every control floating over it. */}
      <div className="fgl-stage" onContextMenu={onStageContextMenu}>
        <FitsViewer
          config={viewerConfig}
          ref={handle}
          tileOptions={props.tileOptions}
          textureBudget={props.textureBudget}
          hiDpiLevels={props.hiDpiLevels}
          markerTooltip={props.markerTooltip}
          onMarkerClick={props.onMarkerClick}
          onCursor={onCursor}
          onFrame={onFrame}
          onReady={() => setReadyTick((t) => t + 1)}
          onError={(e) => {
            setLoading(false);
            props.onError?.(e);
          }}
        >
          {state.graticule && <Graticule getViewer={getViewer} store={readout} />}
          {state.tool === 'ruler' && <RulerOverlay getViewer={getViewer} store={readout} />}
          <FitsLoadingField active={loading} accent={ACCENT} />
        </FitsViewer>
        {props.loadingBar !== false && !loading && <TileLoadingBar color={ACCENT} />}
      </div>
      {props.diagnostics === true && <DiagnosticsPanel />}

      <ToolRail
        tool={state.tool}
        onTool={(t) => setState((s) => ({ ...s, tool: t }))}
        gotoOpen={gotoOpen}
        onGoto={() => setGotoOpen((o) => !o)}
        onFit={() => handle.current?.fitToImage()}
        onSavePng={savePng}
        onHeader={() => setHeaderOpen(true)}
        hasHeader={headerUrl !== null}
      />

      <BandRail
        model={rail}
        title={title}
        fields={props.fields}
        field={props.field}
        onFieldChange={props.onFieldChange}
        onSelect={onSelectDisplay}
      />

      {gotoOpen && (
        <GotoOverlay
          target={state.target}
          targetInside={targetInside}
          onGo={goTo}
          onClear={clearTarget}
          onClose={() => setGotoOpen(false)}
        />
      )}

      {/* Right control dock — Display + Layers. Height hugs the content (then
          scrolls); collapse slides it off the right edge (kept mounted so the
          panel state survives + animates). */}
      <aside className={`fgl-glass fgl-dock${dockOpen ? '' : ' closed'}`} aria-label="Display controls" aria-hidden={!dockOpen}>
        {displayPanel}
        {layersPanel}
      </aside>
      <button
        type="button"
        className={`fgl-glass fgl-dock-tab${dockOpen ? '' : ' closed'}`}
        aria-label={dockOpen ? 'Collapse controls' : 'Expand controls'}
        aria-expanded={dockOpen}
        title={dockOpen ? 'Collapse controls' : 'Expand controls'}
        onClick={toggleDock}
      >
        {dockOpen ? '›' : '‹'}
      </button>

      <StatusPill
        store={readout}
        bandLabel={single ? labelOf(state.band) : 'RGB'}
        bandTitle={activeBands.map(labelOf).join(' · ')}
        stretch={state.stretch}
        showValue={!isTrilogyComposite(state)}
        target={state.target}
        targetInside={targetInside}
      />

      {menu !== null && (
        <ContextMenu x={menu.x} y={menu.y} sky={menu.sky} onCopyLink={makeShareUrl} onClose={() => setMenu(null)} />
      )}
      {headerOpen && headerUrl !== null && (
        <HeaderPanel url={headerUrl} title={headerLabel} onClose={() => setHeaderOpen(false)} />
      )}
    </div>
  );
}

/**
 * Mutable holder for the per-frame status readouts (cursor sky position + zoom).
 * The explorer's `onCursor`/`onFrame` callbacks write into it and bump `version`;
 * only the `<StatusPill>` and the canvas overlays subscribe, so a pointer move or
 * zoom frame re-renders those leaves instead of reconciling the whole control
 * surface at frame rate.
 */
interface ReadoutStore {
  cursor: CursorInfo | null;
  frame: ViewerFrameInfo | null;
  /** Live ruler measurement (measure tool); null when idle/inactive. */
  ruler: RulerGeometry | null;
  version: number;
  listeners: Set<() => void>;
}

function createReadoutStore(): ReadoutStore {
  return { cursor: null, frame: null, ruler: null, version: 0, listeners: new Set() };
}

function emitReadout(store: ReadoutStore): void {
  store.version++;
  for (const l of store.listeners) l();
}

/** Subscribe a leaf component to the readout store (re-render on every bump). */
function useReadout(store: ReadoutStore): void {
  useSyncExternalStore(
    (onChange) => {
      store.listeners.add(onChange);
      return (): void => {
        store.listeners.delete(onChange);
      };
    },
    () => store.version,
    () => 0,
  );
}

/** Why a `goTo` attempt failed (drives the box's hint), or `'ok'`. */
export type GoToStatus = 'ok' | 'bad-input' | 'no-wcs';

/**
 * The floating "go to coordinates" box, over the image (the rail's ⌖ button and
 * the `G` key open it). Enter recenters and pins the reticle; Escape clears the
 * pinned target and closes. Escape is handled on the input itself because the
 * window-level shortcut handler deliberately ignores events from form fields.
 */
function GotoOverlay({
  target,
  targetInside,
  onGo,
  onClear,
  onClose,
}: {
  target: { ra: number; dec: number } | null;
  targetInside: boolean | null;
  onGo: (text: string) => GoToStatus;
  onClear: () => void;
  onClose: () => void;
}): JSX.Element {
  const [text, setText] = useState('');
  const [status, setStatus] = useState<GoToStatus>('ok');
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Open focused: the box exists to be typed into.
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  const submit = (): void => {
    if (text.trim() === '') return;
    setStatus(onGo(text));
  };
  const err = status !== 'ok';
  const hint =
    status === 'bad-input'
      ? 'Could not read that as RA/Dec.'
      : status === 'no-wcs'
        ? 'This band has no usable WCS.'
        : target === null
          ? 'Decimal or sexagesimal, ICRS.'
          : `${formatRA(target.ra)} ${formatDec(target.dec)}${targetInside === false ? '  ·  outside image' : ''}`;
  return (
    <div className="fgl-glass fgl-goto-float" role="dialog" aria-label="Go to coordinates">
      <div className="fgl-goto">
        <input
          ref={inputRef}
          className={`fgl-goto-in${err ? ' err' : ''}`}
          type="text"
          value={text}
          placeholder="RA Dec — e.g. 10:00:00 +02:12:00"
          spellCheck={false}
          autoComplete="off"
          aria-label="RA and Dec"
          onChange={(e) => {
            setText(e.target.value);
            setStatus('ok');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onClear();
              onClose();
            }
          }}
        />
        <button type="button" className="fgl-goto-btn" onClick={submit}>
          Go
        </button>
        <button type="button" className="fgl-goto-x" title="Close" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className={`fgl-goto-hint${err ? ' err' : ''}`}>{hint}</div>
      {target !== null && (
        <button
          type="button"
          className="fgl-goto-clear"
          onClick={() => {
            onClear();
            setText('');
            setStatus('ok');
          }}
        >
          Clear crosshair
        </button>
      )}
    </div>
  );
}

/**
 * The right-click menu over the image: copy the sky position under the cursor
 * (decimal degrees or sexagesimal — each item previews exactly what it copies),
 * and "Copy view link", which builds a shareable URL on demand (the URL is never
 * live-updated). The coordinate group is omitted when the click had no sky
 * position (no WCS). Closes on any outside interaction.
 */
function ContextMenu({
  x,
  y,
  sky,
  onCopyLink,
  onClose,
}: {
  x: number;
  y: number;
  sky: { ra: number; dec: number } | null;
  onCopyLink: () => string;
  onClose: () => void;
}): JSX.Element {
  const [copied, setCopied] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ x, y });
  // Keep the menu inside the viewport (it is `position: fixed`).
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const r = el.getBoundingClientRect();
    const nx = x + r.width > window.innerWidth ? Math.max(0, x - r.width) : x;
    const ny = y + r.height > window.innerHeight ? Math.max(0, y - r.height) : y;
    setPos({ x: nx, y: ny });
  }, [x, y]);
  useEffect(() => {
    window.addEventListener('mousedown', onClose);
    window.addEventListener('keydown', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', onClose);
      window.removeEventListener('keydown', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);
  const copy = (key: string, text: string): void => {
    const done = (): void => {
      setCopied(key);
      window.setTimeout(onClose, 700);
    };
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
      navigator.clipboard.writeText(text).then(done, done);
    } else {
      done();
    }
  };
  const decimal = sky !== null ? `${sky.ra.toFixed(6)} ${sky.dec.toFixed(6)}` : '';
  const sexagesimal = sky !== null ? `${formatRA(sky.ra)} ${formatDec(sky.dec)}` : '';
  const item = (key: string, label: string, text: () => string, detail?: string): JSX.Element => (
    <button type="button" className="fgl-menu-item" onClick={() => copy(key, text())}>
      <span>{copied === key ? 'Copied ✓' : label}</span>
      {detail !== undefined && <span className="fgl-menu-detail">{detail}</span>}
    </button>
  );
  return (
    // Stop mousedown from reaching the window closer so the click lands on the item.
    <div
      ref={ref}
      className="fgl-menu"
      role="menu"
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {sky !== null && (
        <>
          {item('decimal', 'Copy coordinates (decimal)', () => decimal, decimal)}
          {item('sexagesimal', 'Copy coordinates (sexagesimal)', () => sexagesimal, sexagesimal)}
          <div className="fgl-menu-sep" />
        </>
      )}
      {item('link', 'Copy view link', onCopyLink)}
    </div>
  );
}

interface HeaderCard {
  keyword: string;
  value: string | number | boolean | null;
  comment: string;
}
interface HeaderDoc {
  version: number;
  source_file: string;
  cards: HeaderCard[];
}

/** Render a FITS card value the DS9 way: booleans as T/F, undefined as blank. */
function fmtHeaderValue(v: string | number | boolean | null): string {
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'T' : 'F';
  return String(v);
}

/** A modal FITS-header viewer: fetches the band's header.json sidecar on demand and
 *  lists the full ordered card set. Closes on backdrop click or Escape. */
function HeaderPanel({
  url,
  title,
  onClose,
}: {
  url: string;
  title: string;
  onClose: () => void;
}): JSX.Element {
  const [doc, setDoc] = useState<HeaderDoc | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let live = true;
    setDoc(null);
    setErr(false);
    fetch(url)
      .then((r) => (r.ok ? (r.json() as Promise<HeaderDoc>) : Promise.reject(new Error(String(r.status)))))
      .then((d) => {
        if (live) setDoc(d);
      })
      .catch(() => {
        if (live) setErr(true);
      });
    return () => {
      live = false;
    };
  }, [url]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const commentLike = (k: string): boolean => k === 'COMMENT' || k === 'HISTORY' || k === '';
  return (
    <div className="fgl-modal" onMouseDown={onClose}>
      <div className="fgl-hdr" onMouseDown={(e) => e.stopPropagation()}>
        <div className="fgl-hdr-head">
          <span>FITS header · {title}</span>
          <button type="button" className="fgl-hdr-x" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <div className="fgl-hdr-body">
          {err ? (
            <div className="fgl-hdr-msg">No header available for this band.</div>
          ) : doc === null ? (
            <div className="fgl-hdr-msg">Loading…</div>
          ) : (
            doc.cards.map((c, i) =>
              commentLike(c.keyword) ? (
                <div key={i} className="fgl-hdr-card comment">
                  <span className="fgl-hdr-k">{c.keyword}</span>
                  <span className="fgl-hdr-v">{c.comment || fmtHeaderValue(c.value)}</span>
                </div>
              ) : (
                <div key={i} className="fgl-hdr-card">
                  <span className="fgl-hdr-k">{c.keyword}</span>
                  <span className="fgl-hdr-eq">=</span>
                  <span className="fgl-hdr-v">{fmtHeaderValue(c.value)}</span>
                  {c.comment !== '' && <span className="fgl-hdr-c">/ {c.comment}</span>}
                </div>
              ),
            )
          )}
        </div>
      </div>
    </div>
  );
}

/** A Canvas2D RA/Dec graticule stacked over the GL canvas; redraws each frame by
 *  subscribing to the readout store (the per-frame leaf pattern of StatusPill). */
function Graticule({
  getViewer,
  store,
}: {
  getViewer: () => FitsViewerCore | null;
  store: ReadoutStore;
}): JSX.Element {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useReadout(store);
  useEffect(() => {
    drawGraticule(ref.current, getViewer());
  });
  return <canvas ref={ref} className="fgl-grat" aria-hidden="true" />;
}

/** A Canvas2D ruler line + measurement label stacked over the GL canvas; redraws by
 *  subscribing to the readout store (which the measure tool bumps on every drag move,
 *  and which the per-frame onFrame/onCursor traffic bumps so it stays glued on zoom). */
function RulerOverlay({
  getViewer,
  store,
}: {
  getViewer: () => FitsViewerCore | null;
  store: ReadoutStore;
}): JSX.Element {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useReadout(store);
  useEffect(() => {
    drawRuler(ref.current, getViewer(), store.ruler);
  });
  return <canvas ref={ref} className="fgl-ruler" aria-hidden="true" />;
}

/** One `key value` cell of the status pill. */
function StatusItem({
  k,
  title,
  className,
  children,
}: {
  k: string;
  title?: string;
  className?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <span className={`fgl-item${className === undefined ? '' : ` ${className}`}`} title={title}>
      <i>{k}</i>
      <b>{children}</b>
    </span>
  );
}

/**
 * Status pill — the bottom-centre glass readout: dual RA/Dec (sexagesimal +
 * decimal), the cursor's pixel value per active band, pixel position, zoom, and
 * `band · stretch`. Grows to show the pinned go-to target, and separation +
 * position angle while the ruler has a measurement. The only chrome that updates
 * per frame, so it subscribes to the readout store itself.
 */
function StatusPill({
  store,
  bandLabel,
  bandTitle,
  stretch,
  showValue,
  target,
  targetInside,
}: {
  store: ReadoutStore;
  bandLabel: string;
  /** The full active-band list, for the mode cell's tooltip. */
  bandTitle: string;
  stretch: string;
  /** Hide the per-band pixel values (a many-band weighted composite). */
  showValue: boolean;
  target: { ra: number; dec: number } | null;
  targetInside: boolean | null;
}): JSX.Element {
  useReadout(store);
  const { cursor, frame, ruler } = store;
  const inside = cursor !== null && cursor.insideImage;
  const ra = cursor?.ra ?? null;
  const dec = cursor?.dec ?? null;
  // The value is sampled from the displayed LOD; flag it when that isn't native (1:1).
  const binned = inside && !cursor.native;
  return (
    <div className="fgl-glass fgl-status">
      <StatusItem k="α" className="coord">
        {ra !== null ? formatRA(ra) : '—'}
      </StatusItem>
      <StatusItem k="δ" className="coord">
        {dec !== null ? formatDec(dec) : '—'}
      </StatusItem>
      <span className="fgl-status-deg">
        {ra !== null && dec !== null ? `(${ra.toFixed(5)}, ${dec.toFixed(5)})` : ''}
      </span>
      <span className="fgl-vsep" aria-hidden="true" />
      {showValue && (
        <StatusItem
          k={`val${binned ? '*' : ''}`}
          className="val"
          title={binned ? `binned · pyramid level ${cursor.level}` : undefined}
        >
          {inside ? cursor.values.map(fmtVal).join(' ') : '—'}
        </StatusItem>
      )}
      <StatusItem k="x,y" className="pix">
        {inside ? `${Math.floor(cursor.worldX)}, ${Math.floor(cursor.worldY)}` : '—'}
      </StatusItem>
      <StatusItem k="zoom">{frame !== null ? `${frame.zoom.toFixed(2)}×` : '—'}</StatusItem>
      <span className="fgl-status-mode" title={bandTitle}>
        {bandLabel} · {stretch}
      </span>
      {target !== null && (
        <>
          <span className="fgl-vsep" aria-hidden="true" />
          <StatusItem
            k={`target${targetInside === false ? '*' : ''}`}
            title={targetInside === false ? 'the pinned target is outside the image' : undefined}
          >
            {`${formatRA(target.ra)} ${formatDec(target.dec)}`}
          </StatusItem>
        </>
      )}
      {ruler !== null && (
        <>
          <span className="fgl-vsep" aria-hidden="true" />
          <StatusItem k="sep" title={`${ruler.pixelDist.toFixed(2)} px`}>
            {ruler.sepDeg !== null ? formatSeparation(ruler.sepDeg) : `${ruler.pixelDist.toFixed(1)} px`}
          </StatusItem>
          {ruler.paDeg !== null && <StatusItem k="PA">{`${ruler.paDeg.toFixed(1)}°`}</StatusItem>}
        </>
      )}
    </div>
  );
}

const ROOT_STYLE: CSSProperties = {
  position: 'relative',
  width: '100%',
  height: '100%',
  overflow: 'hidden',
  background: '#0b0910',
};

const STYLE_ID = 'fgl-explorer-styles';
function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return;
  const el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = STYLE_CSS;
  document.head.appendChild(el);
}

/**
 * Inject the explorer stylesheet once (idempotent; SSR-safe no-op). The exported
 * standalone controls (`Knob`/`TrilogyControls`/`TrilogyWeightMatrix`) call this
 * on mount themselves; a host composing custom chrome from `fgl-*` classes can
 * call it directly. Standalone embeds get the explorer's design tokens by
 * wrapping the controls in an element with the `fgl-embed` class (a host can
 * override the CSS custom properties on that element to restyle).
 */
export const ensureExplorerStyles = ensureStyles;

const STYLE_CSS = `
/* ---- tokens: the chrome floats over always-dark imagery, so its colours are
   pinned to one dusk palette (no light theme). The glass fill is opaque enough
   that text stays legible even over a white/grey stretch. ------------------ */
.fgl-explorer,.fgl-embed{--bg:#16131c;--card:#1f1b27;--card-hover:#2a2435;--surface:#241f2e;
  --line:#332c40;--line2:#423a52;--text:#f1ecf6;--dim:#b8aec6;--faint:#8b8398;
  --accent:#fb923c;--accent-hover:#fdba74;--accent-soft:rgba(251,146,60,.14);--accent-ring:rgba(251,146,60,.45);
  --on-accent:#1a1206;--danger:#fb7185;--glass:rgba(28,24,36,.88);
  --sans:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  color:var(--text);font-family:var(--sans);font-size:12px;line-height:1.35;color-scheme:dark;}
.fgl-explorer *,.fgl-embed *{box-sizing:border-box;}
.fgl-explorer button,.fgl-explorer select,.fgl-explorer input{font-family:inherit;}
.fgl-explorer button:focus-visible,.fgl-explorer select:focus-visible{outline:2px solid var(--accent);outline-offset:1px;}
.fgl-mono{font-family:var(--mono) !important;}
.fgl-cap{display:block;margin:0;font-size:11px;font-weight:500;letter-spacing:.025em;text-transform:uppercase;color:var(--faint);}
.fgl-vsep{flex:none;width:1px;height:14px;background:var(--line);}

/* ---- the shared glass surface: every floating control sits on the same
   translucent, blurred panel so the image stays the hero. ----------------- */
.fgl-glass{background:var(--glass);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);
  border:1px solid var(--line);box-shadow:0 20px 25px -5px rgba(0,0,0,.35),0 8px 10px -6px rgba(0,0,0,.3);}
/* A compact inset control (dropdown, text field) on the glass surface. */
.fgl-inset{border-radius:6px;border:1px solid var(--line);background:var(--surface);padding:4px 8px;
  font-size:12px;color:var(--text);min-width:0;}
select.fgl-inset{cursor:pointer;}

/* ---- full-bleed stage (its own stacking context, under the chrome) ------- */
.fgl-stage{position:absolute;inset:0;z-index:0;}
.fgl-grat{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1;}
.fgl-ruler{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;}

/* ---- left tool rail ---------------------------------------------------- */
.fgl-toolrail{position:absolute;left:0;top:50%;transform:translateY(-50%);z-index:5;display:flex;flex-direction:column;
  gap:4px;padding:6px;border-left:0;border-radius:0 12px 12px 0;}
.fgl-tool{position:relative;width:36px;height:36px;display:flex;align-items:center;justify-content:center;background:transparent;
  border:0;border-radius:8px;color:var(--dim);cursor:pointer;padding:0;transition:background-color .15s,color .15s;}
.fgl-tool:hover{color:var(--text);background:var(--card-hover);}
.fgl-tool.on{color:var(--accent);background:var(--accent-soft);}
.fgl-toolsep{width:20px;height:1px;margin:2px auto;background:var(--line);}

/* ---- top-centre band rail ---------------------------------------------- */
.fgl-bandrail{position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:5;display:flex;align-items:center;
  gap:6px;padding:6px 8px;border-radius:12px;max-width:calc(100% - 24px);}
.fgl-bandrail-title{padding:0 6px;font-family:var(--mono);font-size:12px;color:var(--dim);white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;}
.fgl-bandrail .fgl-vsep{height:20px;margin:0 2px;}

/* ---- right control dock ------------------------------------------------ */
.fgl-dock{position:absolute;right:0;top:64px;z-index:5;width:240px;max-height:calc(100% - 128px);overflow-y:auto;
  padding:12px;border-right:0;border-radius:12px 0 0 12px;transition:transform .2s ease-out,visibility 0s;}
.fgl-dock.closed{transform:translateX(100%);visibility:hidden;pointer-events:none;transition:transform .2s ease-out,visibility 0s .2s;}
.fgl-dock-tab{position:absolute;top:80px;right:240px;z-index:6;width:16px;height:44px;display:flex;align-items:center;
  justify-content:center;padding:0;border-right:0;border-radius:8px 0 0 8px;color:var(--faint);cursor:pointer;
  font-size:13px;line-height:1;transition:right .2s ease-out,color .15s;}
.fgl-dock-tab.closed{right:0;}
.fgl-dock-tab:hover{color:var(--text);}
.fgl-section{display:flex;flex-direction:column;gap:12px;}
.fgl-section-sep{margin-top:12px;padding-top:12px;border-top:1px solid var(--line);gap:4px;}
.fgl-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.fgl-summary{font-family:var(--mono);font-size:10px;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.fgl-group{display:flex;flex-direction:column;gap:6px;}

/* ---- chips (stretch mode, preset, sub-mode) ---------------------------- */
.fgl-chips{display:flex;flex-wrap:wrap;gap:3px;}
.fgl-chips-fill .fgl-chip{flex:1;}
.fgl-chip{border:0;background:transparent;border-radius:6px;padding:4px 6px;font-size:12px;line-height:1.35;color:var(--dim);
  cursor:pointer;white-space:nowrap;transition:background-color .15s,color .15s;}
.fgl-chip:hover{background:var(--card-hover);}
.fgl-chip.on{background:var(--accent-soft);color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent-ring);}
.fgl-chip:disabled{opacity:.4;cursor:not-allowed;}
.fgl-chip:disabled:hover{background:transparent;}

/* ---- limits: histogram + draggable black/white-point handles ----------- */
.fgl-hist{position:relative;-webkit-user-select:none;user-select:none;touch-action:none;}
.fgl-hist svg{display:block;width:100%;height:40px;}
.fgl-hist-clip{fill:var(--bg);fill-opacity:.55;}
.fgl-hist-handle{position:absolute;top:0;width:12px;height:40px;transform:translateX(-50%);cursor:ew-resize;outline:none;}
.fgl-hist-line{display:block;width:1px;height:100%;margin:0 auto;background:var(--text);}
.fgl-hist-grip{position:absolute;left:50%;width:8px;height:8px;border-radius:50%;background:#fff;transform:translateX(-50%);
  box-shadow:0 1px 2px rgba(0,0,0,.5);}
.fgl-hist-handle.lo .fgl-hist-grip{bottom:-2px;}
.fgl-hist-handle.hi .fgl-hist-grip{top:-2px;}
.fgl-hist-handle:focus-visible .fgl-hist-grip{background:var(--accent);}
.fgl-hist-handle:focus-visible .fgl-hist-line{background:var(--accent);}
.fgl-limits-vals{display:flex;align-items:center;gap:4px;margin-top:6px;}
.fgl-limits-dash{color:var(--faint);}
.fgl-num{flex:1;min-width:0;width:100%;border-radius:6px;border:1px solid var(--line);background:var(--surface);color:var(--dim);
  font-family:var(--mono) !important;font-size:10px;text-align:center;padding:2px 4px;outline:none;font-variant-numeric:tabular-nums;}
.fgl-num:focus{border-color:var(--accent);color:var(--text);}
.fgl-scanning{font-size:10px;color:var(--faint);padding:6px 0;}

/* ---- labelled sliders (trilogy knobs, contrast, saturation, temperature) */
.fgl-tri{display:flex;flex-direction:column;gap:6px;}
.fgl-tri-warn{font-size:10px;line-height:1.4;color:var(--accent);background:var(--accent-soft);
  border:1px solid var(--accent-ring);border-radius:6px;padding:5px 7px;}
.fgl-tri-row{display:flex;align-items:center;gap:8px;}
.fgl-tri-lbl{flex:none;min-width:56px;font-family:var(--mono);font-size:10px;color:var(--faint);}
.fgl-tri-range{flex:1;min-width:0;width:100%;height:4px;margin:0;accent-color:var(--accent);cursor:ew-resize;}
.fgl-tri-val{flex:none;min-width:32px;text-align:right;font-family:var(--mono);font-size:10px;color:var(--dim);
  font-variant-numeric:tabular-nums;}

/* ---- trilogy weight matrix + rotary knobs ------------------------------ */
.fgl-wmx{display:flex;flex-direction:column;gap:4px;}
.fgl-wmx-head{display:flex;align-items:center;justify-content:space-between;gap:4px;}
.fgl-wmx-actions{display:flex;flex:none;gap:4px;}
.fgl-wmx-cols{display:flex;align-items:center;justify-content:flex-end;gap:4px;padding-right:2px;}
.fgl-wmx-cols span{width:30px;text-align:center;font-family:var(--mono);font-size:9px;font-weight:600;}
.fgl-wrow{display:flex;align-items:center;gap:6px;}
.fgl-wrow.off{opacity:.5;}
.fgl-wchk{flex:none;width:12px;height:12px;margin:0;accent-color:var(--accent);cursor:pointer;}
.fgl-wlbl{flex:1;min-width:0;display:flex;align-items:center;gap:6px;font-family:var(--mono);font-size:10px;color:var(--dim);}
.fgl-wswatch{flex:none;width:8px;height:8px;border-radius:2px;border:1px solid var(--line);}
.fgl-wname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.fgl-wknobs{display:flex;flex:none;gap:4px;}
.fgl-knob{display:block;margin:0 auto;cursor:ns-resize;touch-action:none;outline:none;overflow:visible;
  -webkit-tap-highlight-color:transparent;-webkit-user-select:none;user-select:none;}
.fgl-knob-well{fill:var(--surface);stroke:var(--line);stroke-width:1;}
.fgl-knob-track{fill:none;stroke:var(--line2);stroke-linecap:round;}
.fgl-knob-fill{fill:none;stroke:var(--knob-color);stroke-linecap:round;
  filter:drop-shadow(0 0 1.5px var(--knob-color));}
.fgl-knob-notch{fill:var(--knob-color);stroke:var(--surface);stroke-width:.6;}
.fgl-knob-num{fill:var(--text);font-family:var(--mono);font-size:9px;font-variant-numeric:tabular-nums;
  letter-spacing:-.02em;pointer-events:none;user-select:none;}
.fgl-knob:hover .fgl-knob-track{stroke:var(--faint);}
.fgl-knob:focus-visible .fgl-knob-well{stroke:var(--accent);}
.fgl-knob:focus-visible .fgl-knob-num{fill:var(--accent);}
/* Dimmed (off) rows already get opacity .5 from .fgl-wrow.off; also kill the
   channel glow so a dimmed knob reads as flat/inactive, not lit. */
.fgl-wrow.off .fgl-knob-fill{filter:none;}

/* ---- RGB channel pickers ----------------------------------------------- */
.fgl-chan{display:flex;align-items:center;gap:6px;}
.fgl-chan-dot{flex:none;width:10px;height:10px;border-radius:2px;}
.fgl-chan select{flex:1;width:100%;}

/* ---- colormap dropdown ------------------------------------------------- */
.fgl-cmap{position:relative;}
.fgl-cmap-trigger{display:flex;align-items:center;gap:8px;width:100%;cursor:pointer;}
.fgl-cmap-bar{flex:1;height:14px;border-radius:2px;box-shadow:inset 0 0 0 1px var(--line);}
.fgl-cmap-name{font-family:var(--mono);text-transform:capitalize;}
.fgl-cmap-caret{color:var(--faint);}
/* In flow (not absolutely positioned): the dock hugs its content and scrolls, so
   an overlaid popover would be clipped by it; opening instead grows the dock. */
.fgl-cmap-pop{margin-top:4px;border-radius:6px;border:1px solid var(--line);background:var(--card);padding:4px;}
.fgl-cmap-rev{display:flex;align-items:center;justify-content:space-between;width:100%;border:0;background:transparent;
  border-radius:4px;padding:4px 8px;font-size:12px;color:var(--dim);cursor:pointer;}
.fgl-cmap-rev:hover,.fgl-cmap-opt:hover{background:var(--card-hover);}
.fgl-cmap-sep{margin:4px 0;border-top:1px solid var(--line);}
.fgl-cmap-opt{display:flex;align-items:center;gap:8px;width:100%;border:0;background:transparent;border-radius:4px;
  padding:4px 6px;font-size:12px;color:var(--dim);cursor:pointer;}
.fgl-cmap-opt.on{color:var(--text);}
.fgl-cmap-optname{width:56px;text-align:right;font-family:var(--mono);text-transform:capitalize;}
.fgl-cmap-check{width:12px;color:var(--accent);}

/* ---- toggle rows (Layers) + the shared switch knob --------------------- */
.fgl-tg{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;border:0;background:transparent;
  padding:4px 0;font-size:12px;color:var(--dim);text-align:left;cursor:pointer;}
.fgl-tg:hover{color:var(--text);}
.fgl-tg:disabled{color:var(--faint);cursor:default;}
.fgl-tg-hint{margin-left:6px;font-size:10px;color:var(--faint);}
.fgl-switch{position:relative;display:inline-block;flex:none;width:28px;height:16px;border-radius:999px;background:var(--line2);
  transition:background-color .15s;}
.fgl-switch::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#fff;
  transition:left .15s;}
.fgl-switch.on{background:var(--accent);}
.fgl-switch.on::after{left:14px;}

/* ---- go-to-coordinate box (below the band rail, clear of the dock) ----- */
.fgl-goto-float{position:absolute;top:64px;left:50%;transform:translateX(-50%);z-index:7;
  width:min(384px,calc(100% - 96px));padding:8px;border-radius:12px;}
.fgl-goto{display:flex;gap:6px;align-items:center;}
.fgl-goto-in{flex:1;min-width:0;background:var(--surface);border:1px solid var(--line);border-radius:6px;color:var(--text);
  font-family:var(--mono) !important;font-size:12px;padding:6px 8px;outline:none;}
.fgl-goto-in::placeholder{color:var(--faint);}
.fgl-goto-in:focus{border-color:var(--accent);}
.fgl-goto-in.err{border-color:var(--danger);}
.fgl-goto-btn{background:transparent;border:0;border-radius:6px;color:var(--dim);font-size:12px;padding:6px 10px;cursor:pointer;
  transition:background-color .15s,color .15s;}
.fgl-goto-btn:hover,.fgl-goto-x:hover{background:var(--card-hover);color:var(--text);}
.fgl-goto-x{display:flex;align-items:center;justify-content:center;width:28px;height:28px;background:transparent;border:0;
  border-radius:6px;color:var(--faint);font-size:16px;line-height:1;cursor:pointer;padding:0;}
.fgl-goto-hint{margin-top:4px;padding:0 4px;font-family:var(--mono);font-size:10px;color:var(--faint);}
.fgl-goto-hint.err{color:var(--danger);}
.fgl-goto-clear{margin-top:2px;padding:0 4px;background:transparent;border:0;font-size:10px;color:var(--faint);cursor:pointer;
  text-underline-offset:2px;}
.fgl-goto-clear:hover{color:var(--text);text-decoration:underline;}

/* ---- bottom-centre status pill ----------------------------------------- */
.fgl-status{position:absolute;bottom:16px;left:50%;transform:translateX(-50%);z-index:5;display:flex;align-items:center;
  gap:16px;max-width:calc(100% - 24px);overflow:hidden;white-space:nowrap;border-radius:12px;padding:8px 16px;
  font-family:var(--mono);font-size:12px;}
.fgl-item{display:flex;align-items:baseline;gap:4px;}
.fgl-item i{font-style:normal;color:var(--faint);}
.fgl-item b{font-weight:500;color:var(--text);font-variant-numeric:tabular-nums;}
.fgl-item.coord b{display:inline-block;min-width:11ch;}
.fgl-item.val b{display:inline-block;min-width:6ch;}
.fgl-item.pix b{display:inline-block;min-width:10ch;}
.fgl-status-deg{min-width:22ch;font-size:10px;color:var(--faint);font-variant-numeric:tabular-nums;}
.fgl-status-mode{color:var(--faint);}
@media (max-width:1100px){.fgl-status-deg,.fgl-item.pix{display:none;}}
@media (max-width:640px){.fgl-status{gap:10px;padding:6px 10px;font-size:11px;}.fgl-status-mode,.fgl-item.val{display:none;}}

/* ---- right-click context menu ------------------------------------------ */
.fgl-menu{position:fixed;z-index:2147483647;background:var(--card);border:1px solid var(--line);border-radius:8px;
  padding:4px;box-shadow:0 20px 25px -5px rgba(0,0,0,.45),0 8px 10px -6px rgba(0,0,0,.4);}
.fgl-menu{min-width:220px;}
.fgl-menu-item{display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;background:transparent;border:0;
  color:var(--text);font-size:12px;padding:6px 12px;border-radius:5px;cursor:pointer;white-space:nowrap;}
.fgl-menu-item:hover{background:var(--card-hover);}
.fgl-menu-detail{font-family:var(--mono);font-size:10px;color:var(--faint);}
.fgl-menu-sep{margin:4px 0;border-top:1px solid var(--line);}

/* ---- FITS header modal -------------------------------------------------- */
.fgl-modal{position:fixed;inset:0;z-index:2147483646;background:rgba(8,6,12,.62);display:flex;
  align-items:center;justify-content:center;padding:24px;}
.fgl-hdr{display:flex;flex-direction:column;width:min(640px,92vw);max-height:82vh;background:var(--card);
  border:1px solid var(--line);border-radius:12px;box-shadow:0 18px 60px rgba(0,0,0,.6);overflow:hidden;}
.fgl-hdr-head{display:flex;align-items:center;justify-content:space-between;padding:11px 14px;
  border-bottom:1px solid var(--line);color:var(--text);font-size:12px;font-weight:500;}
.fgl-hdr-x{background:transparent;border:0;color:var(--faint);font-size:18px;line-height:1;cursor:pointer;padding:0 4px;border-radius:4px;}
.fgl-hdr-x:hover{color:var(--text);}
.fgl-hdr-body{overflow:auto;padding:8px 14px 12px;font-family:var(--mono);font-size:11px;line-height:1.55;}
.fgl-hdr-card{display:flex;gap:7px;white-space:pre-wrap;word-break:break-word;}
.fgl-hdr-card.comment{color:var(--faint);}
.fgl-hdr-k{color:var(--accent);min-width:80px;flex:none;}
.fgl-hdr-eq{color:var(--faint);}
.fgl-hdr-v{color:var(--text);}
.fgl-hdr-c{color:var(--faint);}
.fgl-hdr-msg{color:var(--dim);padding:14px 0;text-align:center;}

@media (prefers-reduced-motion:reduce){.fgl-dock,.fgl-dock.closed,.fgl-dock-tab,.fgl-switch,.fgl-switch::after{transition:none;}}
`;

export default FitsExplorer;
