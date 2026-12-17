/**
 * Pure view-state logic for `<FitsExplorer>` — no React, no GL, no DOM, so it
 * unit-tests under Node (the repo's pure-logic / side-effect split).
 *
 * `<FitsExplorer>` is the batteries-included tier: it owns the interactive view
 * state (which band(s) are shown, the R/G/B assignment, stretch, colormap,
 * north-up) and derives the `ViewerConfig` the controlled `<FitsViewer>` consumes.
 * This module is the decision layer behind it:
 *
 *  - the **dataset is pure inventory** (bands + where they live + a grid group);
 *    RGB role assignment is *view state* a user changes live, never a data fact.
 *  - RGB compositing is the one operation constrained by grid: bands carry a
 *    `gridGroup` (co-gridded) and optionally a `gridFamily` (co-gridded OR nested
 *    across pixel scales, e.g. MIRI 60 mas under NIRCam 30 mas), and the picker
 *    offers an RGB channel a band only within the active family
 *    (`compositeGroupOf`; cross-grid filters grey out). The authoritative gate
 *    stays the renderer's at composite time (`nestingOffset`) — these ids are the
 *    advisory hints the UI greys by, exactly as the producer's build emits them.
 */

import {
  fitsglConfigFromDataset,
  parseSkyCoord,
  rainbowWeights,
  skyToPix,
  DEFAULT_TRILOGY_PARAMS,
  MAX_BANDS,
  type BandWeight,
  type ColormapName,
  type DatasetManifest,
  type FitsglConfig,
  type StretchMode,
  type TanWcs,
  type TrilogyParams,
  type TrilogyStats,
  type ViewerConfig,
  type ViewerView,
} from '../index.js';

/** One band in the explorer's inventory: a name + where its pyramid lives + grid. */
export interface ExplorerBand {
  /** Stable key the view references. */
  name: string;
  /** Manifest URL(s) for the band's pyramid(s); length 1 today (M6 = N). */
  tiles: string[];
  /** Display label; defaults to `name`. */
  label?: string;
  /**
   * Co-gridded grouping id. Bands sharing it can be RGB-composited; the picker
   * greys cross-group bands. Defaults to 0 (a single-grid dataset = one group).
   */
  gridGroup?: number;
  /**
   * Composite family id: bands that are co-gridded OR nest into one finest grid
   * across pixel scales (`2^k`, aligned pixel corners). Bands sharing it can be
   * composited together — the coarser ones are upsampled at draw time. Omitted ⇒
   * the family is the `gridGroup` (an old dataset, or one with a single scale).
   */
  gridFamily?: number;
  /** Native pixel scale, for a scale-bar / label. */
  pixelScaleArcsec?: number;
  /** Pivot wavelength (microns), for ordering filters blue→red in the trilogy
   *  rainbow auto-assign. Omitted ⇒ the band sorts by declaration order. */
  wavelengthMicron?: number;
  /** Pre-computed display histogram (wire shape) seeding the stretch panel so it
   *  need not scan live; counts per bin over `[lo, hi]`. Omitted ⇒ scan on first frame. */
  histogram?: { counts: number[]; lo: number; hi: number };
  /** Pre-computed global trilogy stats (native z=0); drives a stable, color-preserving
   *  trilogy stretch with no live rescan. Omitted ⇒ trilogy falls back to a percentile fit. */
  trilogy?: TrilogyStats;
  /** Pre-computed whole-image DS9/IRAF zscale cuts `[z1, z2]` for the "zscale" preset. */
  zscale?: readonly [number, number];
}

/** The producer's default view (from `[viewer]` / `defaultView`). All overridable. */
export interface ExplorerDefaultView {
  mode?: 'single' | 'rgb';
  band?: string;
  r?: string;
  g?: string;
  b?: string;
  /** Optional weighted-trilogy seed: participating bands + per-band (R,G,B) weights. */
  weights?: Array<{ band: string; weight: BandWeight }>;
  stretch?: StretchMode;
  /** Producer-tuned trilogy knobs; unset knobs keep `DEFAULT_TRILOGY_PARAMS`. */
  trilogy?: Partial<TrilogyParams>;
  colormap?: ColormapName;
  northUp?: boolean;
}

/** Mutually-exclusive cursor mode the left tool rail selects (extensible: future
 *  region/marker tools add members here and a rail button, wired through
 *  `handle.setTool`). `'pan'` is the default (no pointer tool installed). */
export type PointerToolMode = 'pan' | 'ruler';

/** The live, user-mutable view state the component holds. */
export interface ExplorerState {
  mode: 'single' | 'rgb';
  /** Single-band selection. */
  band: string;
  /** RGB channel assignment (always populated within one grid group). */
  rgb: { r: string; g: string; b: string };
  stretch: StretchMode;
  /**
   * Whether the RGB composite was on the trilogy sub-mode when the view last left
   * RGB for a single band. Leaving RGB drops the trilogy curve (a single band
   * takes a plain one), so this is what lets returning to RGB land back on the
   * trilogy composite — with its weights and knobs, which are never cleared —
   * instead of the simple one. Session memory, not part of a shared link.
   */
  resumeTrilogy: boolean;
  /** Trilogy knobs (noiselum/satpercent/noisesig/noisesig0), used when `stretch` is `trilogy`. */
  trilogyParams: TrilogyParams;
  /**
   * Faithful-trilogy weighted composite: per-band (R,G,B) weights keyed by band
   * name, used when `mode==='rgb' && stretch==='trilogy'`. Empty until the user
   * clicks "rainbow", edits a weight, or a weighted default view seeds it — until
   * then the composite falls back to the `rgb` triple on pure per-channel weights.
   */
  weights: Record<string, BandWeight>;
  /** Ordered participating bands for the weighted composite (by name); see `weights`. */
  weightBands: string[];
  /** Single-band colormap (`'gray'` is the grayscale fast path). */
  colormap: ColormapName;
  /** Flip the single-band colormap end-for-end (applied imperatively as a reversed
   *  LUT — the controlled config only carries the colormap *name*). */
  colormapReversed: boolean;
  /** Composite colour saturation (RGB / weighted modes; 1 = identity, 0 = grayscale). */
  saturation: number;
  /** Composite colour temperature / white balance (RGB / weighted modes; 0 = identity,
   *  >0 warm, <0 cool). */
  temperature: number;
  northUp: boolean;
  overlay: boolean;
  /** RA/Dec coordinate grid (graticule) overlay. */
  graticule: boolean;
  /** Active cursor mode (left tool rail). `'ruler'` measures distance + PA on drag. */
  tool: PointerToolMode;
  /**
   * The pinned go-to target (ICRS deg), or null. View state rather than a
   * per-frame readout: it changes once per jump, must survive the viewer rebuild a
   * band-set change triggers, and rides in a shared view link.
   */
  target: { ra: number; dec: number } | null;
}

/** A planned "go to coordinate" jump: where to centre, and the zoom to snap to. */
export interface GoToPlan {
  /** The parsed sky position (ICRS deg) — what the reticle is pinned to. */
  ra: number;
  dec: number;
  /** The world (native-pixel) position to centre on. */
  x: number;
  y: number;
  /**
   * The zoom to apply, or null to leave it alone. Non-null only when the view is
   * zoomed out past native: a jump should not throw away a chosen zoom, but
   * arriving below 1:1 would put the target in an unreadably coarse view.
   */
  zoom: number | null;
}

/**
 * Plan a jump to a free-form coordinate string (`parseSkyCoord` accepts decimal
 * degrees, colon/space sexagesimal, and h-m-s forms). Pure: the caller applies the
 * plan to the viewer and pins the target.
 *
 * Null when the text doesn't parse, there is no usable WCS, or the position does
 * not project to a finite pixel (e.g. the antipode of the tangent point). A
 * position that projects outside the mosaic is a valid plan — the reticle marks
 * where it is, and the host can flag it.
 */
export function planGoTo(text: string, wcs: TanWcs | null, currentZoom: number): GoToPlan | null {
  const parsed = parseSkyCoord(text);
  if (parsed === null || wcs === null) return null;
  const px = skyToPix(wcs, parsed.ra, parsed.dec);
  if (!Number.isFinite(px.x) || !Number.isFinite(px.y)) return null;
  return {
    ra: parsed.ra,
    dec: parsed.dec,
    x: px.x,
    y: px.y,
    zoom: Number.isFinite(currentZoom) && currentZoom < 1 ? 1 : null,
  };
}

/** A band's grid group, defaulting to 0 (one group / single-grid dataset). */
export function gridGroupOf(band: ExplorerBand): number {
  return band.gridGroup ?? 0;
}

/**
 * The id compositing is constrained by: the band's nesting family when the
 * dataset declares one, else its grid group. Every composite rule below (active
 * group, greying, default triple, weighted-composite candidates, the RGB toggle)
 * goes through this, so an old dataset without families behaves exactly as before.
 */
export function compositeGroupOf(band: ExplorerBand): number {
  return band.gridFamily ?? gridGroupOf(band);
}

function find(bands: readonly ExplorerBand[], name: string): ExplorerBand | undefined {
  return bands.find((b) => b.name === name);
}

/**
 * The grid group an RGB composite is currently locked to: the group of the first
 * assigned channel (r→g→b). Null when none resolve (so nothing is greyed).
 */
export function rgbActiveGroup(
  bands: readonly ExplorerBand[],
  rgb: { r: string; g: string; b: string },
): number | null {
  for (const name of [rgb.r, rgb.g, rgb.b]) {
    const band = find(bands, name);
    if (band !== undefined) return compositeGroupOf(band);
  }
  return null;
}

/**
 * Whether `band` may be assigned to an RGB channel given the current selection:
 * true when no channel is set yet, or when it shares the active group. This is the
 * greying rule — once a channel is chosen, cross-grid bands become unselectable.
 */
export function isBandSelectableForRgb(
  band: ExplorerBand,
  bands: readonly ExplorerBand[],
  rgb: { r: string; g: string; b: string },
): boolean {
  const active = rgbActiveGroup(bands, rgb);
  return active === null || compositeGroupOf(band) === active;
}

/** The largest co-gridded group — the natural default for an RGB composite. */
function largestGroup(bands: readonly ExplorerBand[]): ExplorerBand[] {
  const groups = new Map<number, ExplorerBand[]>();
  for (const b of bands) {
    const g = compositeGroupOf(b);
    const list = groups.get(g);
    if (list === undefined) groups.set(g, [b]);
    else list.push(b);
  }
  let best: ExplorerBand[] = [];
  for (const list of groups.values()) if (list.length > best.length) best = list;
  return best;
}

/**
 * A valid default RGB triple: the producer's `r/g/b` if all three exist, else the
 * first three bands of the largest co-gridded group (padded by repeating the last
 * so the triple is always within one grid and always renderable).
 */
function defaultTriple(
  bands: readonly ExplorerBand[],
  dv: ExplorerDefaultView | undefined,
): { r: string; g: string; b: string } {
  if (
    dv?.r !== undefined &&
    dv.g !== undefined &&
    dv.b !== undefined &&
    find(bands, dv.r) !== undefined &&
    find(bands, dv.g) !== undefined &&
    find(bands, dv.b) !== undefined
  ) {
    return { r: dv.r, g: dv.g, b: dv.b };
  }
  const group = largestGroup(bands);
  const pick = (i: number): string => (group[Math.min(i, group.length - 1)] ?? bands[0]).name;
  return { r: pick(0), g: pick(1), b: pick(2) };
}

/**
 * The initial live state from the inventory + the producer's default view. Mode
 * defaults to the producer's choice, else `single`. The RGB triple is always a
 * valid co-gridded set even when the default view names none.
 */
export function defaultExplorerState(
  bands: readonly ExplorerBand[],
  dv?: ExplorerDefaultView,
): ExplorerState {
  if (bands.length === 0) throw new Error('FitsExplorer: at least one band is required');
  const band = dv?.band !== undefined && find(bands, dv.band) !== undefined ? dv.band : bands[0].name;
  // Seed a weighted-trilogy composite if the producer shipped one and every named
  // band resolves; otherwise start empty (the composite falls back to the triple).
  const seed = (dv?.weights ?? []).filter((w) => find(bands, w.band) !== undefined);
  const weights: Record<string, BandWeight> = {};
  for (const w of seed) weights[w.band] = w.weight;
  return {
    mode: dv?.mode ?? 'single',
    band,
    rgb: defaultTriple(bands, dv),
    stretch: dv?.stretch ?? 'asinh',
    resumeTrilogy: false,
    trilogyParams: { ...DEFAULT_TRILOGY_PARAMS, ...dv?.trilogy },
    weights,
    weightBands: seed.map((w) => w.band),
    colormap: dv?.colormap ?? 'gray',
    colormapReversed: false,
    saturation: 1,
    temperature: 0,
    northUp: dv?.northUp ?? true,
    overlay: false,
    graticule: false,
    tool: 'pan',
    target: null,
  };
}

/** The band name backing an RGB role in the current state. */
export function bandForRole(state: ExplorerState, role: 'r' | 'g' | 'b'): string {
  return state.rgb[role];
}

/** The bands of the active grid group — the candidates a weighted composite mixes. */
export function groupBands(
  bands: readonly ExplorerBand[],
  activeGroup: number | null,
): ExplorerBand[] {
  return bands.filter((b) => activeGroup === null || compositeGroupOf(b) === activeGroup);
}

/**
 * Whether the view is a faithful-trilogy weighted composite (RGB mode + trilogy
 * curve). In this state the renderer uses the N-band weighted path, not the
 * strict-3 RGB path — so band selection comes from the weight matrix, not r/g/b.
 */
export function isTrilogyComposite(state: ExplorerState): boolean {
  return state.mode === 'rgb' && state.stretch === 'trilogy';
}

/**
 * The ordered, de-duplicated participating bands + (R,G,B) weights of a trilogy
 * composite. When the user has set weights (`weightBands` non-empty) those drive
 * it; otherwise it falls back to the `rgb` triple on pure per-channel weights
 * (red/green/blue) — so 3-band trilogy is the faithful composite's special case.
 * Duplicate band names (the padded triple can repeat a band) are merged by summing
 * weights, so the composite never builds two managers for one pyramid. Pure.
 */
export function trilogyComposite(state: ExplorerState): Array<{ band: string; weight: BandWeight }> {
  const entries: Array<[string, BandWeight]> =
    state.weightBands.length > 0
      ? state.weightBands.map((n) => [n, state.weights[n] ?? [0, 0, 0]])
      : [
          [state.rgb.r, [1, 0, 0]],
          [state.rgb.g, [0, 1, 0]],
          [state.rgb.b, [0, 0, 1]],
        ];
  const merged = new Map<string, [number, number, number]>();
  for (const [name, w] of entries) {
    const cur = merged.get(name);
    if (cur === undefined) merged.set(name, [w[0], w[1], w[2]]);
    else {
      cur[0] += w[0];
      cur[1] += w[1];
      cur[2] += w[2];
    }
  }
  return [...merged.entries()].map(([band, weight]) => ({ band, weight }));
}

/** The bands currently driving the display (1 single, 3 RGB, N weighted trilogy). */
export function activeBandNames(state: ExplorerState): string[] {
  if (state.mode === 'single') return [state.band];
  if (isTrilogyComposite(state)) return trilogyComposite(state).map((e) => e.band);
  return [state.rgb.r, state.rgb.g, state.rgb.b];
}

/** Evenly subsample `items` down to `cap`, always keeping the first and last
 *  (so a wavelength-ordered rainbow keeps its blue and red endpoints). */
function evenSubsample<T>(items: readonly T[], cap: number): T[] {
  if (items.length <= cap) return items.slice();
  const idx = new Set<number>();
  for (let i = 0; i < cap; i++) idx.add(Math.round((i * (items.length - 1)) / (cap - 1)));
  return [...idx].sort((a, b) => a - b).map((i) => items[i]);
}

/**
 * Auto-fill rainbow weights for a trilogy composite: take the active grid group's
 * bands, order them by wavelength (bluest first; bands with no wavelength sort to
 * the end in declaration order), cap to `MAX_BANDS` (keeping the blue/red ends),
 * and assign `rainbowWeights(n)[i]`. Returns the `{weights, weightBands}` patch the
 * component merges into state. Pure — re-runnable on demand.
 */
export function rainbowAction(
  bands: readonly ExplorerBand[],
  activeGroup: number | null,
): { weights: Record<string, BandWeight>; weightBands: string[] } {
  const sorted = groupBands(bands, activeGroup)
    .slice()
    .sort((a, b) => (a.wavelengthMicron ?? Infinity) - (b.wavelengthMicron ?? Infinity));
  const participating = evenSubsample(sorted, MAX_BANDS);
  const w = rainbowWeights(participating.length);
  const weights: Record<string, BandWeight> = {};
  participating.forEach((b, i) => {
    weights[b.name] = w[i];
  });
  return { weights, weightBands: participating.map((b) => b.name) };
}

/**
 * Derive the controlled `ViewerConfig` for `<FitsViewer>` from the inventory +
 * live state. Stretch *ranges* are deliberately omitted — the explorer drives the
 * black/white points imperatively (high-frequency drags shouldn't churn React),
 * so the config carries only the shared transfer curve; `<FitsViewer>` then
 * auto-stretches a freshly-switched source, which the explorer reads back to seed
 * its sliders. The overlay/catalog is pushed imperatively too (a URL the host
 * fetches), so it is not a config field here.
 */
export function deriveViewerConfig(bands: readonly ExplorerBand[], state: ExplorerState): ViewerConfig {
  let view: ViewerView;
  if (state.mode === 'rgb') {
    // Trilogy in RGB mode is the faithful weighted composite (locked decision):
    // each band stretched by its own levels, then a weighted average. Other RGB
    // curves keep the strict-3 path; the byte-identical {r,g,b} view drives it.
    view = isTrilogyComposite(state)
      ? { mode: 'multiband', bands: trilogyComposite(state) }
      : { mode: 'rgb', r: state.rgb.r, g: state.rgb.g, b: state.rgb.b };
  } else {
    view =
      state.colormap === 'gray'
        ? { mode: 'single', band: state.band }
        : { mode: 'single', band: state.band, colormap: state.colormap };
  }
  return {
    bands: bands.map((b) => ({ name: b.name, tiles: b.tiles })),
    view,
    stretch: { mode: state.stretch },
    northUp: state.northUp,
  };
}

/** Map a `FitsglConfig`'s inventory to explorer bands (the turnkey `config` path). */
export function explorerBandsFromConfig(config: FitsglConfig): ExplorerBand[] {
  return config.dataset.bands.map((b) => {
    const band: ExplorerBand = { name: b.name, tiles: b.tiles.slice(), gridGroup: b.grid.group };
    if (b.grid.family !== undefined) band.gridFamily = b.grid.family;
    if (b.label !== undefined) band.label = b.label;
    if (b.grid.pixelScaleArcsec !== undefined) band.pixelScaleArcsec = b.grid.pixelScaleArcsec;
    if (b.pivotUm !== undefined) band.wavelengthMicron = b.pivotUm;
    if (b.stats?.histogram !== undefined) band.histogram = b.stats.histogram;
    if (b.stats?.trilogy !== undefined) band.trilogy = b.stats.trilogy;
    if (b.stats?.zscale !== undefined) band.zscale = b.stats.zscale;
    return band;
  });
}

/** Map a `FitsglConfig`'s `defaultView` to the explorer's default-view shape. */
export function defaultViewFromConfig(config: FitsglConfig): ExplorerDefaultView {
  const dv = config.defaultView;
  const out: ExplorerDefaultView = { mode: dv.mode };
  if (dv.band !== undefined) out.band = dv.band;
  if (dv.r !== undefined) out.r = dv.r;
  if (dv.g !== undefined) out.g = dv.g;
  if (dv.b !== undefined) out.b = dv.b;
  if (dv.weights !== undefined) {
    out.weights = dv.weights.map((w) => ({ band: w.band, weight: w.weight }));
  }
  if (dv.stretch?.mode !== undefined) out.stretch = dv.stretch.mode;
  if (dv.trilogy !== undefined) out.trilogy = { ...dv.trilogy };
  if (dv.colormap !== undefined) out.colormap = dv.colormap;
  if (dv.northUp !== undefined) out.northUp = dv.northUp;
  return out;
}

/**
 * Build the explorer's inventory from a legacy `dataset.json` (`DatasetManifest`)
 * — a thin wrapper over `fitsglConfigFromDataset` (grid groups via the
 * authoritative `gridsMatch`, URLs resolved against `datasetUrl`). Lets a host (or
 * the demo) feed today's dataset manifest into `<FitsExplorer>` until a
 * `fitsgl.json` is emitted and `loadFitsglConfig` is used instead.
 */
export function explorerBandsFromDataset(
  dataset: DatasetManifest,
  datasetUrl: string,
): ExplorerBand[] {
  return explorerBandsFromConfig(fitsglConfigFromDataset(dataset, datasetUrl));
}

/** The producer's default view from a dataset manifest's `default_rgb` (if any). */
export function defaultViewFromDataset(dataset: DatasetManifest): ExplorerDefaultView {
  const rgb = dataset.default_rgb;
  if (rgb === null) return { mode: 'single' };
  return { mode: 'rgb', r: rgb.r, g: rgb.g, b: rgb.b };
}

// ---------------------------------------------------------------------------
// Band rail + tool + layout — pure UI-state decision logic for the floating chrome.
// Kept here (not in explorer.tsx) so it unit-tests under Node, per the repo's
// pure-logic / side-effect split. The band rail is modelled on the ACTIVE
// SOURCE's bands (a "frame seam"): there is one source today, but a future
// Frames model passes a different frame's bands/state to the same helpers with
// no rail rewrite.
// ---------------------------------------------------------------------------

/** Whether any co-gridded group holds ≥2 bands — i.e. an RGB composite is
 *  possible at all (the band rail shows its RGB toggle only when this is true). */
export function canComposite(bands: readonly ExplorerBand[]): boolean {
  const counts = new Map<number, number>();
  for (const b of bands) {
    const g = compositeGroupOf(b);
    counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  for (const n of counts.values()) if (n >= 2) return true;
  return false;
}

/** One selectable band chip in single mode. `keyHint` is the 1-based number-key
 *  shortcut (1–9), or 0 when the band is past the 9th (no key bound). */
export interface BandChip {
  name: string;
  label: string;
  active: boolean;
  keyHint: number;
}

/** The compact R/G/B → band mapping shown on the rail in RGB mode (selection +
 *  mode only — detailed assignment lives in the Display panel). */
export interface BandRailChannel {
  role: 'r' | 'g' | 'b';
  name: string;
  label: string;
}

/** Everything the band rail needs to render, derived from the active source's
 *  inventory + view state. `show` is false for a single-band dataset (the rail
 *  dropdown is hidden and the band name surfaces in the status pill instead). */
export interface BandRailModel {
  show: boolean;
  mode: 'single' | 'rgb';
  canComposite: boolean;
  chips: BandChip[];
  channels: BandRailChannel[] | null;
}

/** Pure: derive the band-rail model from the inventory + live state. */
export function bandRailModel(bands: readonly ExplorerBand[], state: ExplorerState): BandRailModel {
  const labelOf = (name: string): string => find(bands, name)?.label ?? name;
  const chips: BandChip[] = bands.map((b, i) => ({
    name: b.name,
    label: b.label ?? b.name,
    active: state.mode === 'single' && state.band === b.name,
    keyHint: i < 9 ? i + 1 : 0,
  }));
  const channels: BandRailChannel[] | null =
    state.mode === 'rgb'
      ? (['r', 'g', 'b'] as const).map((role) => ({ role, name: state.rgb[role], label: labelOf(state.rgb[role]) }))
      : null;
  return {
    show: bands.length >= 2,
    mode: state.mode,
    canComposite: canComposite(bands),
    chips,
    channels,
  };
}

/** Whether the active band(s) carry precomputed zscale cuts — drives whether the
 *  Display panel's "zscale" limit preset is offered. */
export function hasZscalePreset(bands: readonly ExplorerBand[], state: ExplorerState): boolean {
  const names = state.mode === 'single' ? [state.band] : [state.rgb.r, state.rgb.g, state.rgb.b];
  return names.some((n) => find(bands, n)?.zscale !== undefined);
}

// ---- display helpers -------------------------------------------------------

/** The transfer curve to fall back to when a view leaves the trilogy composite
 *  (trilogy is offered as the RGB sub-mode, so dropping to a single band or to
 *  the simple 3-band composite needs a plain curve). */
export function leaveTrilogy(stretch: StretchMode): StretchMode {
  return stretch === 'trilogy' ? 'asinh' : stretch;
}

/**
 * Select a single band from the band rail / number keys. Leaving RGB drops the
 * trilogy composite curve (see `leaveTrilogy`) but remembers it was on
 * (`resumeTrilogy`) so `enterRgb` can restore it; a band flip while already in
 * single mode keeps the curve, so blinking through bands never changes the look.
 */
export function selectBand(state: ExplorerState, name: string): ExplorerState {
  if (state.mode !== 'rgb') return { ...state, mode: 'single', band: name };
  return {
    ...state,
    mode: 'single',
    band: name,
    stretch: leaveTrilogy(state.stretch),
    resumeTrilogy: state.stretch === 'trilogy',
  };
}

/**
 * Enter RGB mode from the band rail. If the composite was on trilogy when the
 * view last left RGB, return to it — the weights and trilogy knobs were kept, so
 * the composite comes back exactly as it was (e.g. the producer's default).
 * Otherwise the current curve carries over. A no-op when already in RGB.
 */
export function enterRgb(state: ExplorerState): ExplorerState {
  if (state.mode === 'rgb') return state;
  return {
    ...state,
    mode: 'rgb',
    stretch: state.resumeTrilogy ? 'trilogy' : state.stretch,
    resumeTrilogy: false,
  };
}

/**
 * The one black/white range a simple RGB composite shares across its channels:
 * the envelope (min of mins, max of maxes) of the per-channel ranges, so no
 * band's data is clipped. Undefined entries are skipped; null when none resolve.
 */
export function sharedRange(
  ranges: ReadonlyArray<{ min: number; max: number } | undefined>,
): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const r of ranges) {
    if (r === undefined || !Number.isFinite(r.min) || !Number.isFinite(r.max)) continue;
    if (r.min < min) min = r.min;
    if (r.max > max) max = r.max;
  }
  return min <= max ? { min, max } : null;
}

/** Scale a range about its midpoint by a contrast factor (1 = unchanged, >1
 *  narrows the window → more contrast). Non-positive/non-finite factors act as 1. */
export function applyContrast(
  base: { min: number; max: number },
  contrast: number,
): { min: number; max: number } {
  const c = Number.isFinite(contrast) && contrast > 0 ? contrast : 1;
  const mid = (base.min + base.max) / 2;
  const half = (base.max - base.min) / 2 / c;
  return { min: mid - half, max: mid + half };
}

// ---- layout chrome (persisted to localStorage, global key) -----------------

/** Persisted shell chrome — whether the right control dock is open. Distinct
 *  from `ExplorerState` (the view): this is the workspace arrangement, never
 *  part of a shareable view link. */
export interface LayoutState {
  /** The right Display/Layers dock is slid open (false = collapsed to its tab). */
  dockOpen: boolean;
}

const LAYOUT_SCHEMA = 2;

/** The default layout: dock open. */
export function defaultLayoutState(): LayoutState {
  return { dockOpen: true };
}

/** Serialize layout chrome for localStorage (schema-tagged). */
export function serializeLayoutState(state: LayoutState): string {
  return JSON.stringify({ v: LAYOUT_SCHEMA, dockOpen: state.dockOpen });
}

/**
 * Parse persisted layout chrome, fail-safe: any malformed/partial/hostile value
 * (including the pre-dock schema-1 inspector layout) falls back to the default,
 * so a corrupt localStorage entry can never break the shell.
 */
export function parseLayoutState(raw: string | null): LayoutState {
  const base = defaultLayoutState();
  if (raw === null) return base;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return base;
  }
  if (typeof obj !== 'object' || obj === null) return base;
  const o = obj as Record<string, unknown>;
  return { dockOpen: typeof o.dockOpen === 'boolean' ? o.dockOpen : base.dockOpen };
}
