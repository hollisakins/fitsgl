/**
 * FitsViewer — a standalone WebGL2 viewer over a Phase 2b `TilePyramid`.
 *
 * Renders native-pixel image tiles to a canvas with mouse-drag pan, scroll-wheel
 * zoom anchored on the cursor, and an on-the-fly linear stretch applied in the
 * fragment shader (the raw float pixel values live in the textures untouched).
 *
 * Rendering is on demand: a frame is scheduled whenever the camera moves or a
 * tile finishes loading, rather than running a continuous loop. Each frame picks
 * the level whose resolution matches the current zoom, draws the visible tiles,
 * and — for any target tile still loading — draws the best already-resident
 * coarser ancestor in its place for progressive refinement.
 */

import type { TilePyramid } from '../fpack/tile-source.js';
import type { Manifest } from '../manifest.js';
import { noteDiagEvent, registerDiagGauge } from '../diagnostics.js';
import { Camera } from './camera.js';
import type { WorldBounds } from './camera.js';
import {
  createColormapTexture,
  createProgram,
  createTileTexture,
  createUnitQuadVAO,
} from './gl-util.js';
import { TILE_VERT } from './shaders/tile.vert.js';
import { TILE_FRAG } from './shaders/tile.frag.js';
import {
  STRETCH_MODE_IDS,
  DEFAULT_TRILOGY_K,
  DEFAULT_TRILOGY_PARAMS,
  MAX_BANDS,
  trilogyLevels,
  trilogyLevelsForBands,
  combineTrilogyLuminance,
  type StretchMode,
  type TrilogyStats,
  type TrilogyParams,
  type TrilogyLevels,
} from './stretch.js';
import { resolveColormap, type ColormapLUT, type ColormapName } from './colormaps.js';
import {
  IDENTITY_MAT2,
  anchoredZoomCenter,
  northUpOrientation,
  orientedImageSpan,
  panCenter,
  projectWorldToNdc,
  viewportWorldAABB,
  screenToWorld,
  worldToScreen,
  type Mat2,
} from './view-transform.js';
import { parseWcs, pixToSky, type TanWcs } from '../wcs/tan.js';
import {
  finestNestingReference,
  nestingOffset,
  normalizeSource,
  type RenderSource,
} from './render-source.js';
import {
  MarkerStore,
  type MarkerEvent,
  type MarkerHandlers,
  type MarkerInput,
  type MarkerPatch,
  type ResolvedMarker,
} from '../overlay/markers.js';
import { packInstances, packOne } from '../overlay/pack.js';
import {
  resolveTarget,
  targetMarker,
  type ResolvedTarget,
  type TargetInput,
} from '../overlay/target.js';
import { GridIndex } from '../overlay/spatial-index.js';
import { broadPhaseWorldRadius, pickMarker, wasClick } from '../overlay/hit-test.js';
import { OverlayRenderer } from '../overlay/overlay-renderer.js';
import { OverlayPopup } from '../overlay/popup.js';
import {
  RegionStore,
  type RegionEvent,
  type RegionHandlers,
  type RegionInput,
  type RegionPatch,
  type ResolvedRegion,
} from '../overlay/regions.js';
import { packRects, packRectOne } from '../overlay/region-pack.js';
import { buildPolygonFill, buildPolygonStroke } from '../overlay/polygon.js';
import { pickRegion } from '../overlay/region-hit-test.js';
import { RegionRenderer } from '../overlay/region-renderer.js';
import {
  IDENTITY_TEX_TRANSFORM,
  TileManager,
  allLevelTiles,
  bandTexTransform,
  buildLevelGeoms,
  centerOutOrder,
  coarserFallback,
  commonResidentLevel,
  compositeMaxLevel,
  compositeResidency,
  fallbackUV,
  finerFallback,
  resolveDisplayLevel,
  ringTiles,
  targetLevel,
  tileKey,
  tileWorldRect,
  visibleTiles,
  worldPixelToTileIndex,
  TILE_SIZE,
  type BandTileState,
  type LevelGeom,
  type TileCoord,
  type WorldRect,
} from './tile-manager.js';
import { histogram, percentileRange, PERCENTILE_SAMPLE_CAP } from './auto-stretch.js';

/** Maximum zoom-in: this many drawing-buffer pixels per native pixel. */
const MAX_NATIVE_ZOOM = 16;
/** Drop tiles not drawn for more than this many frames. */
const MAX_IDLE_FRAMES = 60;
/** Default GPU texture budget (tiles). */
const DEFAULT_TEXTURE_BUDGET = 200;
/**
 * Max decoded tiles uploaded to the GPU per band per frame. Frame-budgets the
 * texImage2D burst when many tiles arrive at once (parallel decode / warm reload
 * from disk); the rest upload over the next frames, masked by coarse-to-fine.
 */
const MAX_UPLOADS_PER_FRAME = 8;
/**
 * Crossfade-in duration (ms) for a tile that appears OVER finer detail — the
 * zoom-OUT level switch, where the incoming coarse tile replaces sharper content
 * still resident underneath and a hard cut would pop. The tile ramps alpha 0→1
 * over this window while that finer detail shows through. A zoom-IN tile (or a
 * fresh load over a coarse ancestor) instead hard-cuts in at full opacity: fading
 * sharp detail up over a blurry ancestor blends two different-σ images, which
 * reads as the noise "melting" — see `appearOpacity`. Kept short so the zoom-out
 * dissolve reads as a settle, not an animation. 0 disables the fade entirely.
 */
const DEFAULT_CROSSFADE_MS = 150;
/** Prefetch ring width in tiles beyond the viewport edge (P5). */
const PREFETCH_MARGIN = 1;
/** Quiet period after the last camera move before the camera counts as settled
 *  (gates the final prefetch pass + the speculative finer-level index warm). */
const PREFETCH_IDLE_MS = 150;
/**
 * Leading-edge throttle for speculative ring/parent prefetch DURING motion (ms).
 * The draw loop runs every animation frame while the camera moves, so checking
 * wall-clock elapsed since the last prefetch issues at most one ring/parent batch
 * per this interval — keeping tiles in flight ahead of the viewport edge through a
 * pan/zoom (a warm edge, CARTA's 50ms `ImageThrottleTime`) instead of starting
 * cold at every gesture. `cancelExcept` still aborts batches that scroll away.
 */
const PREFETCH_THROTTLE_MS = 80;
/** Wheel sensitivity: zoom factor per deltaY unit (exponential). */
const WHEEL_ZOOM_RATE = 0.0015;
/** Keyboard zoom step (+/- keys): zoom multiplier per press. */
const KEY_ZOOM_STEP = 1.3;
/** Keyboard pan step (arrow keys): fraction of the smaller viewport edge per press. */
const KEY_PAN_FRACTION = 0.15;
/**
 * Opaque background colour (RGB). The canvas clears to this and the shader emits
 * it for NaN/no-data pixels, so no-data reads identically whether it falls on the
 * cleared frame or over a fallback tile — and occludes the latter (see u_bg in
 * tile.frag). Keep in sync with the clearColor call.
 */
const BG_COLOR: readonly [number, number, number] = [0, 0, 0];

/** Shared empty instance payload for clearing a single-instance overlay pass. */
const EMPTY_INSTANCES = new Float32Array(0);

/**
 * Read-only viewer state reported once per drawn frame. The viewer renders on
 * demand (not a continuous loop), so `onFrame` fires only when something
 * actually drew — which is exactly the signal a UI needs for an FPS readout, a
 * live zoom/level indicator, or a "stretch the visible data" action.
 */
export interface ViewerFrameInfo {
  /** Monotonic frame counter (also drives the LRU/eviction clock). */
  frame: number;
  /** Drawing-buffer pixels per world (native) pixel. 1.0 = native. */
  zoom: number;
  /** World point at the centre of the viewport (native pixels). */
  centerX: number;
  centerY: number;
  /** Pyramid level chosen for this frame (`targetLevel`). */
  level: number;
  /** World-space rectangle currently visible. */
  bounds: WorldBounds;
  /** Number of tiles at `level` intersecting the viewport. */
  visibleTileCount: number;
  /** Whether North-up rotation is currently applied (a usable WCS + enabled). */
  northUp: boolean;
}

/** Cursor position reported by `onCursor` (world pixel + sky, if a WCS is present). */
export interface CursorInfo {
  /** World (native-pixel) coordinates under the cursor. */
  worldX: number;
  worldY: number;
  /** ICRS sky coordinate (degrees), or null when there is no usable WCS. */
  ra: number | null;
  dec: number | null;
  /** Whether the cursor is within the image's pixel bounds. */
  insideImage: boolean;
  /**
   * Data value(s) under the cursor, one per active band (single-band → 1, RGB → 3),
   * parallel to the composite's bands. Each entry is a finite number; `NaN` for a
   * resident no-data pixel; or `null` when that tile is not currently RAM-resident
   * (the readout stays fetch-free — it never kicks a load) or the cursor is outside
   * the image. Sampled from the DISPLAYED level (`level`), so when zoomed out the
   * value is block-decimated, not the native pixel — see `native`. On a default
   * (RICE) pyramid values are lossy-dequantized (display-grade, ~0.03% faithful); on
   * a lossless (GZIP_2) pyramid they are the exact float32 pixels of that level.
   */
  values: ReadonlyArray<number | null>;
  /** Convenience: the primary band's value (`values[0]`), or null. */
  value: number | null;
  /** The pyramid level the value(s) were sampled from (the LOD drawn this frame),
   *  on the viewer's reference grid. */
  level: number;
  /**
   * Per band (parallel to `values`), the level of THAT band's own pyramid each
   * value was read from. Equal to `level` for a band on the reference grid; for a
   * nested coarser band (pixel scale `2^k` × the reference) it is `max(0, level - k)`
   * — `0` means the value is that band's native pixel, which at reference levels
   * finer than `k` is the coarse pixel upsampled under the cursor (exactly what is
   * drawn there).
   */
  bandLevels: ReadonlyArray<number>;
  /** Whether the primary band's value is its true native pixel (`bandLevels[0] === 0`,
   *  i.e. `level === 0` on the reference grid — only near 1:1 zoom); at coarser
   *  levels the value is block-averaged. */
  native: boolean;
  /** The topmost marker under the cursor, or null. Correlates the sky readout
   *  with the overlay hit-test in one event (decision D10). */
  marker: ResolvedMarker | null;
  /** The topmost region (rect/polygon) whose footprint contains the cursor, or
   *  null. Correlates the readout with the region hit-test (issue #16). */
  region: ResolvedRegion | null;
}

/** A point in world (native image-pixel) or drawing-buffer coordinates. */
export interface ToolPoint {
  x: number;
  y: number;
}

/**
 * A pluggable pointer tool (e.g. a ruler or region drawer). Install one with
 * `setTool`; it pre-empts the default pan + marker-click on a left-button press —
 * the press, drag, and release route to the tool instead. `onPointerDown`
 * returning `false` declines the gesture, letting the default pan happen
 * (anything else — including `undefined` — consumes it). Each callback receives
 * the position in BOTH `world` (native image-pixel, orientation-corrected, the
 * same space as `screenToImage`/`pixToSky`) and `buffer` (drawing-buffer pixel)
 * coordinates. The seam is deliberately generic so the ruler — and any future
 * drag-to-create overlay — share one arbitration path rather than each patching
 * the pan handlers.
 */
export interface PointerTool {
  /** Left-button press. Return `false` to let the viewer pan instead (default: consume). */
  onPointerDown?(world: ToolPoint, buffer: ToolPoint, event: MouseEvent): boolean | void;
  /** Pointer drag while the tool holds the gesture (move events arrive window-wide). */
  onPointerMove?(world: ToolPoint, buffer: ToolPoint, event: MouseEvent): void;
  /** Left-button release ending the gesture. */
  onPointerUp?(world: ToolPoint, buffer: ToolPoint, event: MouseEvent): void;
  /** Optional CSS cursor shown while the tool is active (e.g. `'crosshair'`). */
  readonly cursor?: string;
}

/**
 * What `autoStretch` applied, returned so a host can reflect it in its inputs.
 * RGB entries are `null` for a channel whose visible tiles held no finite data
 * (that channel's stretch is left unchanged).
 */
export type AutoStretchResult =
  | { mode: 'single'; min: number; max: number }
  | {
      mode: 'rgb';
      r: [number, number] | null;
      g: [number, number] | null;
      b: [number, number] | null;
    };

/**
 * One band's distribution of the data currently in view: `bins` raw counts over
 * the half-open domain `[lo, hi)`. The domain is a robust wide percentile (not
 * raw min/max) so a few hot pixels don't flatten it; pair it with `setStretch`/
 * `setChannelStretch` to drive a histogram + black/white-point control.
 */
export interface BandHistogram {
  counts: Float32Array;
  lo: number;
  hi: number;
}

/**
 * What `visibleHistogram` returns: one distribution in single-band mode, or one
 * per channel in RGB mode (a channel is `null` when its visible tiles held no
 * finite data — same convention as `AutoStretchResult`).
 */
export type VisibleHistogram =
  | { mode: 'single'; band: BandHistogram }
  | { mode: 'rgb'; r: BandHistogram | null; g: BandHistogram | null; b: BandHistogram | null };

/**
 * A read-only snapshot of the camera (`getCameraState`). World coordinates are
 * native (z=0) image pixels; `zoom` is drawing-buffer pixels per world pixel
 * (1.0 = native). Drives deep-link/restore, PNG export, and split-view sync —
 * the read side that `onFrame` only ever surfaced per-frame before.
 */
export interface CameraState {
  centerX: number;
  centerY: number;
  zoom: number;
}

/**
 * A serializable snapshot of the per-band display state (`getDisplayState`),
 * sufficient to replay the look on another viewer via the existing setters
 * (`setStretch`/`setStretchMode`/`setChannelStretch`/`setBandWeights`/
 * `setColormap`/`setNorthUp`) — the basis for a split-view scale/colormap lock.
 */
export interface DisplayState {
  /** Shared single-band stretch interval. */
  stretchMin: number;
  stretchMax: number;
  /** The transfer curve, shared across RGB channels (D5). */
  stretchMode: StretchMode;
  /** Per-channel [min] for RGB mode (R, G, B); carries the trilogy black points (x0). */
  channelMin: readonly [number, number, number];
  /** Per-channel [max] for RGB mode (R, G, B). */
  channelMax: readonly [number, number, number];
  /** Multiband per-band trilogy weights (empty in single/RGB mode). */
  bandWeights: ReadonlyArray<readonly [number, number, number]>;
  /** The active single-band colormap spec, replayable via `setColormap` (null = grayscale). */
  colormap: ColormapName | ColormapLUT | null;
  /** Whether North-up rotation is currently applied. */
  northUp: boolean;
  /** Which draw path is active this configuration. */
  mode: 'single' | 'rgb' | 'multiband';
}

export interface FitsViewerOptions {
  /**
   * Other grids the viewer may adopt as its REFERENCE grid — pass every band of
   * the dataset (their manifests). The reference grid defines the viewer's world
   * coordinates, WCS, zoom range and tile grid, and a `setSource` cannot move it:
   * it is the finest grid, among the source's bands and these candidates, that
   * every source band nests into (`nestingOffset`: the same grid, or one coarser
   * by a power of two with aligned pixel corners; coarser bands are upsampled onto
   * it at draw time). With candidates, a viewer opened on a coarse band (MIRI)
   * already draws on its family's finest grid (NIRCam), so a later `setSource` to
   * any band of that family is accepted. Default: only the source's own bands.
   */
  referenceCandidates?: readonly Manifest[];
  /** GPU texture budget in tiles (LRU by last visible frame). Default 200. */
  textureBudget?: number;
  /**
   * Select pyramid levels at full device-pixel resolution (one texel per
   * drawing-buffer pixel) rather than per CSS pixel. On a HiDPI/retina display
   * this picks a level one octave finer when zoomed out — crisper, but ~4× the
   * tiles and bytes — matching Leaflet's `detectRetina: true`. Default `false`:
   * levels track the *perceived* (CSS) zoom, so zooming out drops to coarser
   * levels sooner. Either way, zooming in to native still loads z=0.
   */
  hiDpiLevels?: boolean;
  /**
   * Crossfade-in duration (ms) for a tile appearing over finer detail on a
   * zoom-OUT level switch (zoom-in and fresh loads hard-cut in; see
   * `DEFAULT_CROSSFADE_MS`). Default 150; set 0 to disable the fade entirely.
   */
  crossfadeMs?: number;
  /**
   * Freeze the pyramid level for the duration of a gesture. When `true`, the level
   * showing when the gesture began is held and the camera just resamples the
   * resident textures; the correct level is not selected (or its tiles requested)
   * until motion stops. That keeps the displayed noise σ perfectly steady through a
   * zoom, but means sharp imagery cannot even begin loading until the user pauses —
   * the "settle then snap" that reads as clunky.
   *
   * Default `false` (live LOD, like CARTA): the level tracks the zoom every frame
   * and the correct-resolution tiles are requested immediately during the gesture,
   * filled by the resident coarser/finer fallback until they land. Noise still
   * steps once (not continuously), because the displayed pixels come from the
   * finest *resident* level and the real tile hard-cuts in (`appearOpacity`) rather
   * than dissolving. Set `true` to restore the old frozen-level behaviour.
   */
  deferLevelOnInteraction?: boolean;
  /**
   * Called at the end of every drawn frame with read-only viewer state. Use it
   * to drive a telemetry HUD or a visible-data action. Avoid *unconditionally*
   * mutating the viewer from here: a mutation schedules another frame, which
   * calls `onFrame` again — an infinite render loop. Exceptions thrown by the
   * callback are caught and logged so a buggy HUD can't halt rendering.
   */
  onFrame?: (info: ViewerFrameInfo) => void;
  /**
   * Render the image North-up / East-left from the manifest WCS (decision D1).
   * Defaults to `true` when the pyramid carries a usable ICRS TAN WCS, and is
   * forced off (identity orientation) when it does not. Toggle later with
   * `setNorthUp`.
   */
  northUp?: boolean;
  /**
   * Called on cursor movement over the canvas with the world/sky position under
   * the pointer (and the topmost marker, if any), and with `null` when the cursor
   * leaves. Drives a live RA/Dec readout. Independent of North-up: the world->sky
   * mapping is the same whether or not the display is rotated. Coalesced to one
   * call per animation frame.
   */
  onCursor?: (info: CursorInfo | null) => void;
  /**
   * Overlay marker click handler (decision D10). Fires on a non-drag left click
   * over a marker. Settable after construction via `setMarkerHandlers`.
   */
  onMarkerClick?: (e: MarkerEvent) => void;
  /**
   * Overlay marker hover handler: fires when the topmost marker under the pointer
   * *changes* (with the marker, or null on leave). Independent of `onCursor`, so a
   * host wanting only marker events need not also take the RA/Dec readout.
   */
  onMarkerHover?: (e: MarkerEvent | null) => void;
  /**
   * Tooltip content for the built-in popup: called with the hovered marker;
   * return a string (set as text), an `HTMLElement` (rich content), or null to
   * show nothing. The viewer owns one reused popup element.
   */
  markerTooltip?: (m: ResolvedMarker) => string | HTMLElement | null;
  /**
   * Region click handler (issue #16). Fires on a non-drag left click whose world
   * point lies inside a region footprint (and no marker is on top). Settable after
   * construction via `setRegionHandlers`.
   */
  onRegionClick?: (e: RegionEvent) => void;
  /**
   * Region hover handler: fires when the topmost region under the pointer
   * *changes* (with the region, or null on leave). Independent of `onMarkerHover`.
   */
  onRegionHover?: (e: RegionEvent | null) => void;
  /**
   * Tooltip content for a hovered region. The shared popup prefers a marker
   * tooltip when a marker is also under the cursor (markers paint on top).
   */
  regionTooltip?: (r: ResolvedRegion) => string | HTMLElement | null;
}

export class FitsViewer {
  private readonly canvas: HTMLCanvasElement;
  private readonly manifest: Manifest;
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly quadBuffer: WebGLBuffer;
  /**
   * 1×1 R32F NaN texture bound in place of a band with no coverage of a
   * composite tile (`TileManager.absent`). NEAREST sampling makes the whole quad
   * read NaN for that band, and the shader's NaN→zero-contribution rule (D8)
   * composites the remaining bands — so partial filter coverage no longer pins
   * the composite to the coarsest level common to every band.
   */
  private readonly nanTexture: WebGLTexture;
  private readonly camera: Camera;
  /**
   * Tile managers, one per band: length 1 for single-band, length 3 (R, G, B)
   * for an RGB composite. Reassigned by `setSource` (which is grid-preserving),
   * so it is not `readonly`; everything grid-derived below stays `readonly`.
   */
  private bandManagers: TileManager[];
  /**
   * The pyramids behind `bandManagers`, in the same order. Kept so `autoStretch`
   * can read decoded tile values (the managers hold only GPU textures). Length 1
   * for single-band, 3 (R, G, B) for RGB, N for multiband; reassigned by `setSource`.
   */
  private bandPyramids: TilePyramid[];
  /** 'single', 'rgb', or 'multiband' — which draw path and shader mode this frame uses. */
  private mode: 'single' | 'rgb' | 'multiband';
  /** Multiband: per-band (R, G, B) weights, parallel to `bandManagers`. */
  private bandWeights: Array<readonly [number, number, number]> = [];
  /** Multiband: per-band trilogy levels (x0/x2/k), parallel to `bandManagers`;
   *  set by `applyTrilogy`. Empty until a trilogy fit is applied. */
  private bandLevels: TrilogyLevels[] = [];
  /** Per-band GPU texture budget; each manager gets this (so RGB ≈ 3× resident). */
  private readonly textureBudget: number;
  /** The reference grid's level geometry — the one tile grid every band is drawn
   *  on (a nested coarser band maps onto it through its `TileManager`). */
  private readonly geoms: Map<number, LevelGeom>;
  /** Deepest level of the reference pyramid itself. */
  private readonly refMaxLevel: number;
  /**
   * Coarsest reference level every CURRENT band can serve (`compositeMaxLevel`):
   * the reference depth, capped where a nested coarser band runs out of levels.
   * Upper bound only; recomputed by `setSource`.
   */
  private maxLevel: number;
  /**
   * Coarsest level the VIEWER ever displays or falls back to: the level shown at
   * the fit-to-window zoom. Zoom-out is clamped at fit, so levels coarser than
   * this are never the target and only muddy the fallback — capping here keeps the
   * floor no blurrier than the fit view. Recomputed in `updateZoomLimits`, so it
   * tracks window size + DPR (`-1` until the first sizing pass primes it).
   */
  private displayMaxLevel = -1;
  /** Every tile of `displayMaxLevel` — the pinned, always-resident floor grid (the
   *  hole-free fallback). Re-enumerated by `primeFloor` when the floor level changes. */
  private floorTiles: TileCoord[] = [];
  private readonly nativeW: number;
  private readonly nativeH: number;
  private readonly onFrame?: (info: ViewerFrameInfo) => void;
  private readonly hiDpiLevels: boolean;
  /** Crossfade-in duration (ms); 0 disables the fade. See DEFAULT_CROSSFADE_MS. */
  private readonly crossfadeMs: number;
  /** Wall-clock ms captured at the top of the current frame (drives crossfades). */
  private frameNow = 0;
  /** Set when a tile faded in this frame; keeps the loop alive until fades end. */
  private fadeActive = false;
  /** devicePixelRatio of the backing store; kept in sync by syncCanvasSize. */
  private dpr = 1;

  private readonly uP00: WebGLUniformLocation | null;
  private readonly uP10: WebGLUniformLocation | null;
  private readonly uP01: WebGLUniformLocation | null;
  private readonly uP11: WebGLUniformLocation | null;
  private readonly uUV: WebGLUniformLocation | null;
  private readonly uMin: WebGLUniformLocation | null;
  private readonly uMax: WebGLUniformLocation | null;
  private readonly uTile: WebGLUniformLocation | null;
  private readonly uTileG: WebGLUniformLocation | null;
  private readonly uTileB: WebGLUniformLocation | null;
  private readonly uMinRGB: WebGLUniformLocation | null;
  private readonly uMaxRGB: WebGLUniformLocation | null;
  private readonly uMode: WebGLUniformLocation | null;
  private readonly uStretchMode: WebGLUniformLocation | null;
  private readonly uUseColormap: WebGLUniformLocation | null;
  private readonly uColormap: WebGLUniformLocation | null;
  private readonly uOpacity: WebGLUniformLocation | null;
  private readonly uTrilogyK: WebGLUniformLocation | null;
  private readonly uTrilogyLsat: WebGLUniformLocation | null;
  private readonly uSaturation: WebGLUniformLocation | null;
  private readonly uTemperature: WebGLUniformLocation | null;
  private readonly uBg: WebGLUniformLocation | null;
  // Weighted multi-band trilogy (u_mode == 2) uniform-array bases.
  private readonly uBand: WebGLUniformLocation | null;
  private readonly uWeight: WebGLUniformLocation | null;
  private readonly uBx0: WebGLUniformLocation | null;
  private readonly uBx2: WebGLUniformLocation | null;
  private readonly uBk: WebGLUniformLocation | null;
  private readonly uNBands: WebGLUniformLocation | null;
  private readonly uWeightSum: WebGLUniformLocation | null;
  /** Per-channel texcoord transforms (`u_bandXf[MAX_BANDS]`, nested grids). */
  private readonly uBandXf: WebGLUniformLocation | null;
  /** Scratch for the per-draw `u_bandXf` upload (4 floats per band). */
  private readonly xfScratch = new Float32Array(MAX_BANDS * 4);

  private stretchMin = 0;
  private stretchMax = 1;
  private stretchMode: StretchMode = 'linear';
  /** Per-channel display interval for RGB mode (R, G, B). The transfer curve
   *  (`stretchMode`) is shared across channels; only min/max are independent.
   *  In trilogy mode `channelMin` carries the per-channel black points (`x0`). */
  private channelMin: [number, number, number] = [0, 0, 0];
  private channelMax: [number, number, number] = [1, 1, 1];
  /** Trilogy softening (mode 3); single-band uses its own, RGB uses the shared
   *  luminance one. `DEFAULT_TRILOGY_K` until levels are solved. */
  private trilogyK = DEFAULT_TRILOGY_K;
  /** Composite color saturation (1 = identity); applied post-stretch in RGB/weighted modes. */
  private saturation = 1;
  /** Composite white balance (0 = identity, >0 warm, <0 cool); RGB/weighted modes only. */
  private temperature = 0;
  /** Trilogy RGB: bias-subtracted luminance that maps to output 1. */
  private trilogyLsat = 1;
  /** Single-band colormap LUT (texture unit 1), or null for grayscale. */
  private colormapTexture: WebGLTexture | null = null;
  /** The spec last passed to `setColormap`, retained so `getDisplayState` can
   *  report it (the GPU texture alone is not introspectable). A bundled palette
   *  name (replayable across viewers for a colormap lock), a raw LUT, or null for
   *  grayscale ('gray' is normalized to null). */
  private colormapSpec: ColormapName | ColormapLUT | null = null;

  /** Parsed manifest WCS (z=0), or null if absent/unsupported. */
  private readonly wcs: TanWcs | null;
  /** North-up orientation for `wcs` at the image centre; identity if no WCS. */
  private readonly northUpMatrix: Mat2;
  /** Whether North-up is currently applied (also requires a usable WCS). */
  private northUpEnabled: boolean;

  private readonly onCursor?: (info: CursorInfo | null) => void;

  // ---- overlay (M3, decision D10) ----------------------------------------
  private readonly overlay: OverlayRenderer;
  private readonly markers = new MarkerStore();
  private grid = new GridIndex([]);
  private readonly popup: OverlayPopup;
  private markerHandlers: MarkerHandlers;
  // ---- go-to target: one sky-locked reticle, drawn by its own single-instance
  // pass so it is never touched by a host's replace-all `setMarkers`, never
  // hit-tested, and never widens the marker broad phase (see overlay/target.ts).
  private readonly targetOverlay: OverlayRenderer;
  private target: ResolvedTarget | null = null;
  // ---- region overlays (issue #16) ---------------------------------------
  private readonly regionRenderer: RegionRenderer;
  private readonly regions = new RegionStore();
  private regionGrid = new GridIndex([]);
  private regionHandlers: RegionHandlers;
  /** Id of the region currently hovered, so onRegionHover fires only on change. */
  private hoveredRegionId: string | null = null;
  /** Which channel's tooltip the single shared popup is currently showing (so a
   *  mutation/handler-swap on one channel never tears down the other's tooltip). */
  private popupOwner: 'marker' | 'region' | null = null;
  /** Latest un-processed pointer sample; picking is coalesced to one rAF. */
  private pendingPointer: { bufX: number; bufY: number; cssX: number; cssY: number; event: MouseEvent } | null = null;
  private pointerScheduled = false;
  private pointerRaf = 0;
  /** Id of the marker currently hovered, so onMarkerHover fires only on change. */
  private hoveredId: string | null = null;
  /** Left-button press position (buffer px), for click-vs-drag discrimination. */
  private pressX = 0;
  private pressY = 0;

  private frameCounter = 0;
  /** Diagnostics: gauge unregister + WebGL context-loss observation (observe-only). */
  private unregisterGauge: (() => void) | null = null;
  private contextLost = false;
  private readonly onContextLost = (): void => {
    this.contextLost = true;
    noteDiagEvent('webgl-context-lost', `frame ${this.frameCounter}`);
  };
  private readonly onContextRestored = (): void => {
    this.contextLost = false;
    noteDiagEvent('webgl-context-restored', `frame ${this.frameCounter}`);
  };
  private renderScheduled = false;
  private destroyed = false;
  /** Whether the camera has settled (no move for PREFETCH_IDLE_MS): gates ring
   *  prefetch so it never competes with visible-tile fetches mid-interaction. */
  private cameraIdle = false;
  private idleTimerId: ReturnType<typeof setTimeout> | 0 = 0;
  /** Wall-clock ms of the last speculative prefetch pass; throttles ring/parent
   *  prefetch during motion (see PREFETCH_THROTTLE_MS). */
  private lastPrefetchAt = 0;
  /** Level + world bounds of the last drawn frame; `autoStretch` reuses them so
   *  it samples exactly the tiles already on screen (cache hits). */
  private lastLevel = 0;
  private lastBounds: WorldBounds | null = null;
  /** Whether level switches are deferred until the camera settles (option). */
  private readonly deferLevelSwitch: boolean;
  /** Level frozen for the duration of the current gesture; null before the first
   *  frame and whenever a fresh level should be adopted. See `resolveDisplayLevel`. */
  private heldLevel: number | null = null;

  private dragging = false;
  private lastDragX = 0;
  private lastDragY = 0;

  /** The active pointer tool (ruler etc.), or null for default pan/marker-click. */
  private activeTool: PointerTool | null = null;
  /** True while `activeTool` is consuming a press→release gesture (suppresses pan + marker-click). */
  private toolGesture = false;

  private resizeObserver: ResizeObserver | null = null;

  // Bound handlers, retained so destroy() can detach exactly what it attached.
  private readonly onMouseDown: (e: MouseEvent) => void;
  private readonly onMouseMove: (e: MouseEvent) => void;
  private readonly onMouseUp: (e: MouseEvent) => void;
  private readonly onWheel: (e: WheelEvent) => void;
  private readonly onCanvasMove: (e: MouseEvent) => void;
  private readonly onCanvasLeave: () => void;
  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly frame: () => void;
  private readonly pointerFrame: () => void;

  constructor(
    canvas: HTMLCanvasElement,
    source: TilePyramid | RenderSource,
    options: FitsViewerOptions = {},
  ) {
    this.canvas = canvas;
    const norm = normalizeSource(source);
    this.mode = norm.mode;
    // The REFERENCE grid defines world coordinates, the WCS and the tile grid: the
    // finest grid, among the source bands and the host's candidates, that every
    // source band nests into. Same-grid bands keep the first band, as before (ties
    // keep the earliest); a coarser nested band is upsampled onto it at draw time
    // (verified per band below).
    const manifests = norm.pyramids.map((p) => p.getManifest());
    const reference = finestNestingReference(
      manifests,
      [...manifests, ...(options.referenceCandidates ?? [])],
      (m) => m,
    );
    if (reference === null) throw FitsViewer.gridError();
    this.manifest = reference;
    const [nativeH, nativeW] = this.manifest.native_shape;
    this.nativeW = nativeW;
    this.nativeH = nativeH;
    this.refMaxLevel = this.manifest.n_levels;
    this.maxLevel = this.refMaxLevel;
    this.geoms = buildLevelGeoms(this.manifest);
    this.textureBudget = options.textureBudget ?? DEFAULT_TEXTURE_BUDGET;
    this.onFrame = options.onFrame;
    this.onCursor = options.onCursor;
    this.hiDpiLevels = options.hiDpiLevels ?? false;
    this.crossfadeMs = Math.max(0, options.crossfadeMs ?? DEFAULT_CROSSFADE_MS);
    this.deferLevelSwitch = options.deferLevelOnInteraction ?? false;

    // North-up: parse the z=0 WCS (world pixels are native = z=0 pixels) and
    // precompute the orientation at the image centre once — it is a fixed rigid
    // rotation, so pan/zoom preserve it (decision D1/D2). Default on when usable.
    const z0 = this.manifest.levels.find((l) => l.z === 0);
    this.wcs = z0 !== undefined ? parseWcs(z0.wcs) : null;
    this.northUpMatrix =
      this.wcs !== null ? northUpOrientation(this.wcs, nativeW / 2, nativeH / 2) : IDENTITY_MAT2;
    this.northUpEnabled = (options.northUp ?? true) && this.wcs !== null;

    // `alpha: false`: the viewer fully paints the canvas (opaque clear + tiles),
    // so an opaque drawing buffer is correct and avoids the page-composite halo
    // that a premultiplied-alpha context would show where the marker AA fringe
    // drops the framebuffer alpha below 1.
    const gl = canvas.getContext('webgl2', { alpha: false });
    if (gl === null) {
      throw new Error(
        'FitsViewer: WebGL2 is not available (canvas.getContext("webgl2") returned null).',
      );
    }
    this.gl = gl;

    this.program = createProgram(gl, TILE_VERT, TILE_FRAG);
    const quad = createUnitQuadVAO(gl);
    this.vao = quad.vao;
    this.quadBuffer = quad.buffer;
    this.nanTexture = createTileTexture(gl, 1, 1, new Float32Array([NaN]));
    this.uP00 = gl.getUniformLocation(this.program, 'u_p00');
    this.uP10 = gl.getUniformLocation(this.program, 'u_p10');
    this.uP01 = gl.getUniformLocation(this.program, 'u_p01');
    this.uP11 = gl.getUniformLocation(this.program, 'u_p11');
    this.uUV = gl.getUniformLocation(this.program, 'u_uv');
    this.uMin = gl.getUniformLocation(this.program, 'u_min');
    this.uMax = gl.getUniformLocation(this.program, 'u_max');
    this.uTile = gl.getUniformLocation(this.program, 'u_tile');
    this.uTileG = gl.getUniformLocation(this.program, 'u_tileG');
    this.uTileB = gl.getUniformLocation(this.program, 'u_tileB');
    this.uMinRGB = gl.getUniformLocation(this.program, 'u_minRGB');
    this.uMaxRGB = gl.getUniformLocation(this.program, 'u_maxRGB');
    this.uMode = gl.getUniformLocation(this.program, 'u_mode');
    this.uStretchMode = gl.getUniformLocation(this.program, 'u_stretchMode');
    this.uUseColormap = gl.getUniformLocation(this.program, 'u_useColormap');
    this.uColormap = gl.getUniformLocation(this.program, 'u_colormap');
    this.uOpacity = gl.getUniformLocation(this.program, 'u_opacity');
    this.uTrilogyK = gl.getUniformLocation(this.program, 'u_trilogyK');
    this.uTrilogyLsat = gl.getUniformLocation(this.program, 'u_trilogyLsat');
    this.uSaturation = gl.getUniformLocation(this.program, 'u_saturation');
    this.uTemperature = gl.getUniformLocation(this.program, 'u_temperature');
    this.uBg = gl.getUniformLocation(this.program, 'u_bg');
    this.uBand = gl.getUniformLocation(this.program, 'u_band');
    this.uWeight = gl.getUniformLocation(this.program, 'u_weight');
    this.uBx0 = gl.getUniformLocation(this.program, 'u_bx0');
    this.uBx2 = gl.getUniformLocation(this.program, 'u_bx2');
    this.uBk = gl.getUniformLocation(this.program, 'u_bk');
    this.uNBands = gl.getUniformLocation(this.program, 'u_nBands');
    this.uWeightSum = gl.getUniformLocation(this.program, 'u_weightSum');
    this.uBandXf = gl.getUniformLocation(this.program, 'u_bandXf');

    this.camera = new Camera(Math.max(1, canvas.width), Math.max(1, canvas.height));
    if (norm.pyramids.length > MAX_BANDS) {
      throw new Error(
        `FitsViewer: a composite mixes at most ${MAX_BANDS} bands (got ${norm.pyramids.length}).`,
      );
    }
    // Every band must share the reference grid or nest in it (D7 + the nested
    // exception); `buildManagers` throws on a band that does not.
    this.bandManagers = this.buildManagers(norm.pyramids);
    this.maxLevel = this.compositeDepth(this.bandManagers);
    this.bandPyramids = norm.pyramids;
    this.bandWeights = norm.weights ?? [];
    // The fit-level floor grid (the always-resident, hole-free fallback) is primed
    // by `updateZoomLimits` once the viewport is known (`syncCanvasSize`, below),
    // since the floor level depends on the fit zoom. It runs before the first draw.

    // Overlay subsystem (M3): the instanced marker renderer + a reused DOM popup.
    // The marker store/grid stay empty until the host adds markers.
    this.overlay = new OverlayRenderer(gl);
    this.targetOverlay = new OverlayRenderer(gl);
    this.regionRenderer = new RegionRenderer(gl);
    this.popup = new OverlayPopup();
    this.markerHandlers = {
      onMarkerClick: options.onMarkerClick,
      onMarkerHover: options.onMarkerHover,
      markerTooltip: options.markerTooltip,
    };
    this.regionHandlers = {
      onRegionClick: options.onRegionClick,
      onRegionHover: options.onRegionHover,
      regionTooltip: options.regionTooltip,
    };

    gl.clearColor(BG_COLOR[0], BG_COLOR[1], BG_COLOR[2], 1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.frame = () => {
      this.renderScheduled = false;
      if (!this.destroyed) this.draw();
    };
    this.pointerFrame = () => {
      this.pointerScheduled = false;
      if (!this.destroyed) this.processPointer();
    };

    this.onMouseDown = (e) => {
      // Focus the canvas so keyboard shortcuts target this viewer (tabindex set in
      // attachHandlers). preventScroll so a click never jumps the page.
      this.canvas.focus({ preventScroll: true });
      if (e.button !== 0) return;
      const p = this.toBufferCoords(e);
      // An active tool pre-empts pan + marker-click for the gesture it claims.
      if (this.activeTool !== null) {
        const world = screenToWorld(this.camera, this.currentOrientation(), p.x, p.y);
        const consumed = this.activeTool.onPointerDown?.(world, p, e) !== false;
        if (consumed) {
          this.toolGesture = true;
          return;
        }
      }
      this.dragging = true;
      this.lastDragX = p.x;
      this.lastDragY = p.y;
      // Remember the press for click-vs-drag discrimination on mouseup.
      this.pressX = p.x;
      this.pressY = p.y;
    };
    this.onMouseMove = (e) => {
      // Route the drag to the active tool while it holds the gesture (move events
      // are window-wide, so this works even if the pointer leaves the canvas).
      if (this.toolGesture && this.activeTool !== null) {
        const p = this.toBufferCoords(e);
        const world = screenToWorld(this.camera, this.currentOrientation(), p.x, p.y);
        this.activeTool.onPointerMove?.(world, p, e);
        return;
      }
      if (!this.dragging) return;
      const p = this.toBufferCoords(e);
      // Pan through the current orientation so a drag moves the grabbed point
      // with the cursor under North-up too (not just when the view is unrotated).
      const c = panCenter(this.camera, this.currentOrientation(), p.x - this.lastDragX, p.y - this.lastDragY);
      this.camera.setCenter(c.centerX, c.centerY);
      this.lastDragX = p.x;
      this.lastDragY = p.y;
      this.markCameraMoved();
      this.requestRender();
    };
    this.onMouseUp = (e) => {
      // End an active tool's gesture (suppressing the pan/marker-click path below).
      if (this.toolGesture && this.activeTool !== null) {
        this.toolGesture = false;
        if (e.button === 0) {
          const p = this.toBufferCoords(e);
          const world = screenToWorld(this.camera, this.currentOrientation(), p.x, p.y);
          this.activeTool.onPointerUp?.(world, p, e);
        }
        return;
      }
      // `dragging` is set only by a press that began on the canvas, so it gates
      // out a window mouseup whose mousedown landed elsewhere (which would reuse
      // a stale press position and could spuriously fire onMarkerClick).
      const pressedOnCanvas = this.dragging;
      this.dragging = false;
      if (e.button !== 0 || !pressedOnCanvas) return;
      const onMarkerClick = this.markerHandlers.onMarkerClick;
      const onRegionClick = this.regionHandlers.onRegionClick;
      if (onMarkerClick === undefined && onRegionClick === undefined) return;
      const p = this.toBufferCoords(e);
      // Only a press+release that didn't travel (a click, not a pan) can hit an
      // overlay — using mousedown/up rather than the DOM `click`, which can't see
      // the drag distance.
      if (!wasClick(this.pressX, this.pressY, p.x, p.y, this.dpr)) return;
      // Markers paint on top, so a marker under the click always wins: it blocks the
      // region beneath it even when no onMarkerClick is registered (the click is
      // consumed by the marker, not passed through to the region).
      const marker = this.hitTest(p.x, p.y);
      if (marker !== null) {
        onMarkerClick?.(this.buildMarkerEvent(marker, e));
        return;
      }
      if (onRegionClick !== undefined) {
        const region = this.regionHitTest(p.x, p.y);
        if (region !== null) onRegionClick(this.buildRegionEvent(region, e));
      }
    };
    this.onWheel = (e) => {
      e.preventDefault();
      const p = this.toBufferCoords(e);
      const target = this.camera.zoom * Math.pow(2, -e.deltaY * WHEEL_ZOOM_RATE);
      // Anchor the zoom on the world point under the cursor *through the current
      // orientation* — otherwise North-up zooms toward a vertically-flipped point.
      const newZoom = this.camera.clampZoom(target);
      const c = anchoredZoomCenter(this.camera, this.currentOrientation(), p.x, p.y, newZoom);
      this.camera.setZoom(newZoom);
      this.camera.setCenter(c.centerX, c.centerY);
      this.markCameraMoved();
      this.requestRender();
    };
    this.onCanvasMove = (e) => {
      // Run when the host wants the cursor readout OR marker hover/tooltip — not
      // coupled to onCursor alone (so a markers-only host still gets hover).
      if (!this.pointerInterest()) return;
      const rect = this.canvas.getBoundingClientRect();
      const cssX = e.clientX - rect.left;
      const cssY = e.clientY - rect.top;
      this.pendingPointer = {
        bufX: cssX * (this.canvas.width / (rect.width || 1)),
        bufY: cssY * (this.canvas.height / (rect.height || 1)),
        cssX,
        cssY,
        event: e,
      };
      this.schedulePointer();
    };
    this.onCanvasLeave = () => {
      this.pendingPointer = null;
      this.onCursor?.(null);
      this.clearHoverState();
      this.clearRegionHoverState();
    };
    this.onKeyDown = (e) => {
      // Let browser/OS shortcuts (Cmd/Ctrl/Alt combos) pass through untouched.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const panStep = Math.min(this.camera.viewportWidth, this.camera.viewportHeight) * KEY_PAN_FRACTION;
      switch (e.key) {
        case '+':
        case '=':
          this.setZoom(this.camera.zoom * KEY_ZOOM_STEP);
          break;
        case '-':
        case '_':
          this.setZoom(this.camera.zoom / KEY_ZOOM_STEP);
          break;
        case '0':
        case 'f':
        case 'F':
          this.fitToImage();
          break;
        case 'n':
        case 'N':
          this.setNorthUp(!this.northUpEnabled);
          break;
        // Arrows scroll the view in their own direction (reveal content that way).
        case 'ArrowLeft':
          this.panByKey(panStep, 0);
          break;
        case 'ArrowRight':
          this.panByKey(-panStep, 0);
          break;
        case 'ArrowUp':
          this.panByKey(0, panStep);
          break;
        case 'ArrowDown':
          this.panByKey(0, -panStep);
          break;
        default:
          return; // not a shortcut — leave the event alone
      }
      e.preventDefault();
    };

    this.syncCanvasSize();
    this.fitToImage();
    this.attachHandlers();
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    this.unregisterGauge = registerDiagGauge('viewer', () => this.diagnosticState());
    this.requestRender();
  }

  /**
   * Live render-loop state for `diagnosticsSnapshot` (pulled on demand — no
   * per-frame cost). `visible` classifies the last frame's visible tiles per band:
   * a tile that is neither resident, in flight, nor permanently absent is an
   * `orphan` — nothing is loading it, so it appears only if another frame runs.
   * Orphans (or long-lived `loading`) with `msSinceLastFrame` large is the
   * signature of a stalled view.
   */
  private diagnosticState(): Record<string, unknown> {
    const geom = this.geoms.get(this.lastLevel);
    const tiles = geom !== undefined && this.lastBounds !== null ? visibleTiles(geom, this.lastBounds) : [];
    const visible = this.bandManagers.map((m) => {
      let resident = 0;
      let loading = 0;
      let absent = 0;
      let orphan = 0;
      for (const t of tiles) {
        if (m.has(t.level, t.tileX, t.tileY)) resident++;
        else if (m.isInflight(t.level, t.tileX, t.tileY)) loading++;
        else if (m.absent(t.level, t.tileX, t.tileY)) absent++;
        else orphan++;
      }
      return { resident, loading, absent, orphan };
    });
    const floor = this.bandManagers.map((m) => {
      let resident = 0;
      for (const t of this.floorTiles) if (m.has(this.displayMaxLevel, t.tileX, t.tileY)) resident++;
      return resident;
    });
    return {
      mode: this.mode,
      bands: this.bandManagers.length,
      frame: this.frameCounter,
      msSinceLastFrame: this.frameCounter === 0 ? null : Math.round(performance.now() - this.frameNow),
      renderScheduled: this.renderScheduled,
      cameraIdle: this.cameraIdle,
      contextLost: this.contextLost || this.gl.isContextLost(),
      zoom: this.camera.zoom,
      center: [Math.round(this.camera.centerX), Math.round(this.camera.centerY)],
      native: [this.nativeW, this.nativeH],
      level: this.lastLevel,
      floorLevel: this.displayMaxLevel,
      floorTiles: this.floorTiles.length,
      floorResidentPerBand: floor,
      visibleTiles: tiles.length,
      visiblePerBand: visible,
      canvas: [this.canvas.width, this.canvas.height],
      destroyed: this.destroyed,
    };
  }

  // ---- public API ---------------------------------------------------------

  setStretch(min: number, max: number): void {
    this.stretchMin = min;
    this.stretchMax = max;
    this.requestRender();
  }

  /** Select the display transfer curve (`'linear'` | `'log'` | `'asinh'`). */
  setStretchMode(mode: StretchMode): void {
    this.stretchMode = mode;
    this.requestRender();
  }

  /**
   * Composite color saturation, applied post-stretch about the channel-mean
   * luminance (RGB + weighted modes; the single-band path ignores it). `1` is
   * the exact identity, `0` grayscale, `>1` boosts color separation. Clamped to
   * [0, 4]; non-finite input resets to 1. Mirrors `applySaturation` in
   * `stretch.ts` (the shader transcribes that reference).
   */
  setSaturation(saturation: number): void {
    this.saturation = Number.isFinite(saturation)
      ? Math.min(4, Math.max(0, saturation))
      : 1;
    this.requestRender();
  }

  /** The current composite color saturation (see `setSaturation`). */
  get colorSaturation(): number {
    return this.saturation;
  }

  /**
   * Composite color temperature (white balance), applied post-stretch after
   * saturation (RGB + weighted modes; the single-band path ignores it). `0` is
   * the exact identity, positive warms (R up, B down), negative cools. Clamped
   * to [-1, 1]; non-finite input resets to 0. Mirrors `applyTemperature` in
   * `stretch.ts` (the shader transcribes that reference).
   */
  setTemperature(temperature: number): void {
    this.temperature = Number.isFinite(temperature)
      ? Math.min(1, Math.max(-1, temperature))
      : 0;
    this.requestRender();
  }

  /** The current composite color temperature (see `setTemperature`). */
  get colorTemperature(): number {
    return this.temperature;
  }

  /**
   * Set the single-band colormap: a bundled palette name (e.g. `'viridis'`), a
   * raw `Uint8Array` of N×3 RGB bytes, or `null`/`'gray'` for the built-in
   * grayscale path (no LUT). The post-stretch [0,1] scalar is mapped through it;
   * the underlying data is never refetched.
   */
  setColormap(spec: ColormapName | ColormapLUT | null): void {
    // 'gray' is the grayscale fast path (no LUT texture), same as null/default.
    if (spec === null || spec === 'gray') {
      this.clearColormapTexture();
      this.colormapSpec = null;
      this.requestRender();
      return;
    }
    const { rgba, size } = resolveColormap(spec);
    const next = createColormapTexture(this.gl, size, rgba);
    this.clearColormapTexture();
    this.colormapTexture = next;
    this.colormapSpec = spec;
    this.requestRender();
  }

  private clearColormapTexture(): void {
    if (this.colormapTexture !== null) {
      this.gl.deleteTexture(this.colormapTexture);
      this.colormapTexture = null;
    }
  }

  /**
   * Stretch to the `[pLo, pHi]` percentile of the data currently in view — the
   * same tiles this frame drew, so they are cache hits. Single-band mode sets the
   * shared stretch; RGB mode sets each channel from its own band, independently
   * (the transfer curve stays shared, D5, so `stretchMode` is untouched).
   *
   * Resolves `null` before the first frame or when no tile is in view; otherwise
   * the applied range(s), so a host can reflect them in its inputs. Promoted from
   * the demo so a host need not import the internal tile-selection helpers (D11).
   */
  async autoStretch(pLo = 0.01, pHi = 0.99): Promise<AutoStretchResult | null> {
    const bounds = this.lastBounds;
    if (bounds === null) return null;
    const level = this.lastLevel;
    const geom = this.geoms.get(level);
    if (geom === undefined) return null;
    const tiles = visibleTiles(geom, bounds);
    if (tiles.length === 0) return null;

    // lastLevel/lastBounds may predate a just-applied `setSource` (e.g. the RGB
    // toggle calls this right after switching bands), but every band is drawn on
    // the one reference grid and the viewport is unchanged — so the reference tile
    // coords stay valid; each band maps them onto its own tiles (`bandTiles`).
    if (this.mode === 'rgb') {
      // mode==='rgb' ⇒ bandPyramids has exactly 3 entries (normalizeSource invariant).
      const roles = ['r', 'g', 'b'] as const;
      const out: AutoStretchResult = { mode: 'rgb', r: null, g: null, b: null };
      for (let i = 0; i < 3; i++) {
        const range = await this.sampleVisiblePercentile(i, level, tiles, pLo, pHi);
        out[roles[i]] = range;
        if (range !== null) this.setChannelStretch(roles[i], range[0], range[1]);
      }
      return out;
    }

    const range = await this.sampleVisiblePercentile(0, level, tiles, pLo, pHi);
    if (range === null) return null;
    this.setStretch(range[0], range[1]);
    return { mode: 'single', min: range[0], max: range[1] };
  }

  /**
   * The level + tile coords drawn last frame — the set `autoStretch` and
   * `visibleHistogram` sample, so they read exactly what's on screen (cache hits).
   * Returns null before the first frame or when nothing is in view.
   */
  private gatherVisibleTiles(): { level: number; tiles: readonly TileCoord[] } | null {
    const bounds = this.lastBounds;
    if (bounds === null) return null;
    const level = this.lastLevel;
    const geom = this.geoms.get(level);
    if (geom === undefined) return null;
    const tiles = visibleTiles(geom, bounds);
    if (tiles.length === 0) return null;
    return { level, tiles };
  }

  /**
   * The distribution of the data currently in view, as `bins` counts per active
   * band over a robust `[lo, hi]` domain (the 0.1–99.9 percentile, so hot pixels
   * don't flatten it). Single-band → one histogram; RGB → one per channel (each
   * null when that band's visible tiles held no finite data). Resolves null before
   * the first frame or when no tile is in view. Samples the same tiles the last
   * frame drew (cache hits) — the host-facing companion to `autoStretch` for a
   * histogram + black/white-point control (decision D11: a supported capability,
   * not a reach into the internal tile helpers).
   */
  async visibleHistogram(bins = 128): Promise<VisibleHistogram | null> {
    const gathered = this.gatherVisibleTiles();
    if (gathered === null) return null;
    const { level, tiles } = gathered;
    const bandHist = async (i: number): Promise<BandHistogram | null> => {
      const pyramid = this.bandPyramids[i]!;
      // A band may lack coverage of some visible tiles (dropped all-NaN
      // supertiles); fetching those rejects, so histogram only what it has.
      const covered = this.bandTiles(i, level, tiles);
      let arrays: Float32Array[];
      try {
        arrays = await Promise.all(covered.map((t) => pyramid.getTile(t.level, t.tileX, t.tileY)));
      } catch (err) {
        console.warn('FitsViewer.visibleHistogram: tile fetch failed; skipping this band:', err);
        return null;
      }
      const domain = percentileRange(arrays, 0.001, 0.999, PERCENTILE_SAMPLE_CAP);
      if (domain === null) return null;
      const [lo, hi] = domain;
      return { counts: histogram(arrays, bins, lo, hi, PERCENTILE_SAMPLE_CAP), lo, hi };
    };
    if (this.mode === 'rgb') {
      // mode==='rgb' ⇒ bandPyramids has exactly 3 entries (normalizeSource invariant).
      const [r, g, b] = await Promise.all([bandHist(0), bandHist(1), bandHist(2)]);
      return { mode: 'rgb', r, g, b };
    }
    const band = await bandHist(0);
    return band === null ? null : { mode: 'single', band };
  }

  /**
   * Band `i`'s own tiles behind the reference tiles `tiles` at `level`: mapped
   * through the band's level offset (a nested coarse band reads its coarser
   * level, or the level-0 tile several reference tiles share — deduplicated), and
   * restricted to tiles its pyramid covers (dropped all-NaN supertiles reject).
   */
  private bandTiles(i: number, level: number, tiles: readonly TileCoord[]): TileCoord[] {
    const m = this.bandManagers[i]!;
    const pyramid = this.bandPyramids[i]!;
    const seen = new Set<string>();
    const out: TileCoord[] = [];
    for (const t of tiles) {
      const b = m.bandTile(level, t.tileX, t.tileY);
      const key = tileKey(b.level, b.tileX, b.tileY);
      if (seen.has(key) || !pyramid.hasTile(b.level, b.tileX, b.tileY)) continue;
      seen.add(key);
      out.push(b);
    }
    return out;
  }

  /** Fetch band `i`'s tiles behind `tiles` (cache hits) and percentile them. */
  private async sampleVisiblePercentile(
    i: number,
    level: number,
    tiles: readonly TileCoord[],
    pLo: number,
    pHi: number,
  ): Promise<[number, number] | null> {
    const pyramid = this.bandPyramids[i]!;
    try {
      // Skip tiles this band has no coverage of (dropped all-NaN supertiles):
      // fetching one rejects, which would needlessly skip the whole band.
      const covered = this.bandTiles(i, level, tiles);
      const arrays = await Promise.all(covered.map((t) => pyramid.getTile(t.level, t.tileX, t.tileY)));
      return percentileRange(arrays, pLo, pHi, PERCENTILE_SAMPLE_CAP);
    } catch (err) {
      // A tile fetch can fail (network/decoder); auto-stretch is best-effort, so
      // skip this band rather than reject the caller — but keep it visible.
      console.warn('FitsViewer.autoStretch: tile fetch failed; leaving this band unchanged:', err);
      return null;
    }
  }

  // ---- RGB compositing (M4, decisions D7/D8) -----------------------------

  /**
   * Switch what the viewer draws between a single band and an RGB composite, or
   * swap which pyramids fill R/G/B — live, for a band-picker UX. Every band in
   * the new source must share the reference grid or nest in it — a coarser grid
   * by a power of two with aligned pixel corners, upsampled at draw time
   * (`nestingOffset`; D7's one exception). A mismatch throws and the current
   * source is kept (`acceptsSource` asks first). The reference grid is preserved,
   * so North-up, the cursor sky readout, and any markers stay registered. New
   * managers are built and primed before the old ones are destroyed, so GPU
   * textures are never leaked. (A grid outside the reference's nesting family —
   * or a band finer than the reference — needs a new viewer.)
   */
  setSource(source: RenderSource): void {
    const norm = normalizeSource(source);
    if (norm.pyramids.length > MAX_BANDS) {
      throw new Error(
        `FitsViewer: a composite mixes at most ${MAX_BANDS} bands (got ${norm.pyramids.length}).`,
      );
    }
    const next = this.buildManagers(norm.pyramids);
    const old = this.bandManagers;
    this.bandManagers = next;
    this.bandPyramids = norm.pyramids;
    this.bandWeights = norm.weights ?? [];
    // The new source carries a different band set; per-band trilogy levels are
    // stale until the host re-applies a fit (the explorer does on a source swap).
    this.bandLevels = [];
    this.mode = norm.mode;
    // A nested coarser band can cap the selectable depth (`compositeMaxLevel`), so
    // the fit-level floor may move. `updateZoomLimits` re-primes when it does;
    // otherwise prime + budget the unchanged floor on the fresh managers (mirrors
    // the constructor's deferred prime).
    const prevFloor = this.displayMaxLevel;
    this.maxLevel = this.compositeDepth(next);
    this.updateZoomLimits();
    if (this.displayMaxLevel === prevFloor) this.primeFloor();
    for (const m of old) m.destroy();
    this.requestRender();
  }

  /**
   * Set one RGB channel's display interval (min/max). RGB only — in single-band
   * mode use `setStretch`. The transfer curve set by `setStretchMode` is shared
   * across all three channels (decision D5); only the per-channel min/max are
   * independent.
   */
  setChannelStretch(role: 'r' | 'g' | 'b', min: number, max: number): void {
    const i = role === 'r' ? 0 : role === 'g' ? 1 : 2;
    this.channelMin[i] = min;
    this.channelMax[i] = max;
    this.requestRender();
  }

  /**
   * Replace the per-band (R, G, B) weights of a weighted multi-band composite,
   * in band order. Multiband only — high-frequency, like `setChannelStretch`, so
   * weight tweaks repaint without rebuilding the source. The band *set* is fixed
   * by `setSource`; this only changes how the resident bands are mixed. Throws if
   * the count does not match the current band set.
   */
  setBandWeights(weights: ReadonlyArray<readonly [number, number, number]>): void {
    if (weights.length !== this.bandManagers.length) {
      throw new Error(
        `setBandWeights: expected ${this.bandManagers.length} weights, got ${weights.length}.`,
      );
    }
    this.bandWeights = weights.map((w) => [w[0], w[1], w[2]] as const);
    this.requestRender();
  }

  /** Whether the viewer is currently in RGB composite mode. */
  get isRgb(): boolean {
    return this.mode === 'rgb';
  }

  /** Which composite the viewer currently draws: 'single', 'rgb', or 'multiband'. */
  get sourceMode(): 'single' | 'rgb' | 'multiband' {
    return this.mode;
  }

  /**
   * Apply a faithful, color-preserving trilogy stretch from precomputed global
   * per-band stats (`FitsglBandStats`), with no tile rescan — the producer's
   * `mean`/`sigma`/`tail` already describe the whole image at native resolution,
   * so the levels are stable and viewport-independent on the first paint.
   *
   * Single-band: pass one stats object; sets `[x0, x2]` and the solved softening.
   * RGB: pass `[r, g, b]` stats; sets each channel's black point (`x0`) and the
   * shared luminance saturation + softening that preserves color ratios.
   * Multiband: pass one stats per band (same order as the source); each band is
   * stretched by its OWN levels (`x0`/`x2`/`k`) — Dan Coe's faithful composite,
   * no luminance coupling. Does not switch mode — call `setStretchMode('trilogy')`
   * to select the curve. Returns the per-band levels so a host can reflect them.
   */
  applyTrilogy(
    stats: TrilogyStats | readonly TrilogyStats[],
    params: TrilogyParams = DEFAULT_TRILOGY_PARAMS,
  ): TrilogyLevels[] {
    if (this.mode === 'multiband') {
      if (!Array.isArray(stats) || stats.length !== this.bandManagers.length) {
        throw new Error(
          `applyTrilogy: multiband mode needs one stats per band (${this.bandManagers.length}).`,
        );
      }
      this.bandLevels = trilogyLevelsForBands(stats as readonly TrilogyStats[], params);
      this.requestRender();
      return this.bandLevels;
    }
    if (this.mode === 'rgb') {
      if (!Array.isArray(stats) || stats.length !== 3) {
        throw new Error('applyTrilogy: RGB mode needs [r, g, b] stats');
      }
      const triple = stats as unknown as readonly [TrilogyStats, TrilogyStats, TrilogyStats];
      const levels = triple.map((s) => trilogyLevels(s, params)) as [
        TrilogyLevels,
        TrilogyLevels,
        TrilogyLevels,
      ];
      // Per-channel black points (x0) ride in channelMin (u_minRGB); the shared
      // luminance stretch carries saturation + softening. channelMax (x2) is unused
      // by the trilogy branch but is set so switching back to a per-channel mode
      // (linear/log/asinh) renders [x0, x2] — matching the sliders — instead of a
      // stale max left over from before trilogy.
      for (let i = 0; i < 3; i++) {
        this.channelMin[i] = levels[i].x0;
        this.channelMax[i] = levels[i].x2;
      }
      const lum = combineTrilogyLuminance(levels, params.noiselum);
      this.trilogyLsat = lum.lsat;
      this.trilogyK = lum.k;
      this.requestRender();
      return levels;
    }
    if (Array.isArray(stats)) {
      throw new Error('applyTrilogy: single-band mode needs one stats object');
    }
    const lv = trilogyLevels(stats as TrilogyStats, params);
    this.stretchMin = lv.x0;
    this.stretchMax = lv.x2;
    this.trilogyK = lv.k;
    this.requestRender();
    return [lv];
  }

  /**
   * Whether every band of `source` can be drawn on this viewer's reference grid
   * (`nestingOffset` non-null): what `setSource` checks before it switches. A
   * host can ask first and build a new viewer instead of catching the throw.
   */
  acceptsSource(source: RenderSource): boolean {
    const ref = this.manifest;
    return normalizeSource(source).pyramids.every((p) => nestingOffset(ref, p.getManifest()) !== null);
  }

  private static gridError(): Error {
    return new Error(
      'FitsViewer: band grid does not fit the viewer grid — compositing needs the same native grid + WCS, or a coarser grid nested in it (same tangent point, pixel scale 2^k×, pixel corners aligned; decision D7).',
    );
  }

  /**
   * One `TileManager` per band, each on the band's OWN level geometry and the
   * level offset at which its grid nests in the reference (0 = same grid). Throws
   * — before creating anything — if any band does not nest. This is what lets
   * every band reuse the one reference tile selection and grid-derived state.
   */
  private buildManagers(pyramids: readonly TilePyramid[]): TileManager[] {
    const offsets = pyramids.map((p) => nestingOffset(this.manifest, p.getManifest()));
    if (offsets.some((k) => k === null)) throw FitsViewer.gridError();
    return pyramids.map(
      (p, i) =>
        new TileManager(
          this.gl,
          p,
          buildLevelGeoms(p.getManifest()),
          this.textureBudget,
          () => this.requestRender(),
          offsets[i]!,
        ),
    );
  }

  /** Deepest reference level every band in `managers` can serve. */
  private compositeDepth(managers: readonly TileManager[]): number {
    return compositeMaxLevel(
      this.refMaxLevel,
      managers.map((m) => ({ maxLevel: m.maxBandLevel, offset: m.levelOffset })),
    );
  }

  /**
   * Turn North-up rendering on or off. A no-op (stays off) when the pyramid has
   * no usable WCS. Re-fits the zoom limits to the new orientation's extent and
   * keeps the current centre.
   */
  setNorthUp(enabled: boolean): void {
    const next = enabled && this.wcs !== null;
    if (next === this.northUpEnabled) return;
    this.northUpEnabled = next;
    this.updateZoomLimits();
    this.requestRender();
  }

  /** Whether North-up is currently applied. */
  get isNorthUp(): boolean {
    return this.northUpEnabled;
  }

  // ---- overlay markers (M3, decision D10) --------------------------------

  /**
   * Add markers, returning the resolved id of each input in order (auto-filled
   * where omitted). Sky (`ra`/`dec`) markers require a usable WCS at construction
   * — a marker that cannot be placed is dropped (its id is still returned, but a
   * later `updateMarker`/`removeMarker` on it is a no-op). Throws on a duplicate id.
   */
  addMarkers(markers: MarkerInput[]): string[] {
    const ids = this.markers.add(markers, this.wcs);
    this.rebuildGrid();
    this.rebuildOverlayBuffer();
    this.requestRender();
    return ids;
  }

  /** Replace all markers (clear + add). Returns the new ids. */
  setMarkers(markers: MarkerInput[]): string[] {
    const ids = this.markers.replace(markers, this.wcs);
    this.clearHoverState(); // the hovered marker may no longer exist
    this.rebuildGrid();
    this.rebuildOverlayBuffer();
    this.requestRender();
    return ids;
  }

  /**
   * Patch one marker by id (style, position, or data). Returns whether the id
   * existed. A style-only change is O(1) — a single instance slot re-uploaded; a
   * position change additionally rebuilds the hit-test grid.
   */
  updateMarker(id: string, patch: MarkerPatch): boolean {
    const res = this.markers.update(id, patch, this.wcs);
    if (res === null) return false;
    const marker = this.markers.at(res.index);
    if (marker !== undefined) this.overlay.updateInstance(res.index, packOne(marker));
    if (res.positionChanged) this.rebuildGrid();
    this.requestRender();
    return true;
  }

  /** Remove one marker by id. Returns whether it existed. */
  removeMarker(id: string): boolean {
    if (!this.markers.remove(id)) return false;
    if (this.hoveredId === id) this.clearHoverState();
    this.rebuildGrid();
    this.rebuildOverlayBuffer();
    this.requestRender();
    return true;
  }

  /** Remove all markers. */
  clearMarkers(): void {
    if (this.markers.count === 0) return;
    this.markers.clear();
    this.clearHoverState();
    this.rebuildGrid();
    this.rebuildOverlayBuffer();
    this.requestRender();
  }

  /**
   * Set the overlay interaction handlers (click / hover / tooltip), replacing any
   * previously set. A React wrapper can call this each render with fresh closures
   * without rebuilding the viewer; omit a field to disable it.
   */
  setMarkerHandlers(handlers: MarkerHandlers): void {
    this.markerHandlers = handlers;
    // Drop the popup only if it was showing a marker tooltip that no longer exists
    // — never a live region tooltip.
    if (handlers.markerTooltip === undefined && this.popupOwner === 'marker') this.hidePopup();
  }

  // ---- region overlays (issue #16) ---------------------------------------

  /**
   * Add regions (rotatable rects and/or polygons), returning the resolved id of
   * each input in order. Sky-geometry regions require a usable WCS — a region that
   * cannot be placed is dropped (its id is still returned, but a later
   * `updateRegion`/`removeRegion` on it is a no-op). Throws on a duplicate id.
   */
  addRegions(regions: RegionInput[]): string[] {
    const ids = this.regions.add(regions, this.wcs);
    this.rebuildRegionGrid();
    this.rebuildRegionBuffers();
    this.requestRender();
    return ids;
  }

  /** Replace all regions (clear + add). Returns the new ids. */
  setRegions(regions: RegionInput[]): string[] {
    const ids = this.regions.replace(regions, this.wcs);
    this.clearRegionHoverState();
    this.rebuildRegionGrid();
    this.rebuildRegionBuffers();
    this.requestRender();
    return ids;
  }

  /**
   * Patch one region by id (style, geometry, or data). Returns whether the id
   * existed. A style-only change to a rect is O(1) (one instance slot re-uploaded);
   * a geometry change, or any change to a polygon, rebuilds the affected buffers.
   */
  updateRegion(id: string, patch: RegionPatch): boolean {
    const res = this.regions.update(id, patch, this.wcs);
    if (res === null) return false;
    if (res.geometryChanged) this.rebuildRegionGrid(); // any centre move re-grids
    const region = this.regions.at(res.index);
    if (region === undefined || res.shapeChanged) {
      // A rect<->polygon flip changes both the rect instance set and the polygon
      // set, so rebuild both buffers.
      this.rebuildRegionBuffers();
    } else if (region.shape === 'rect') {
      // A rect edit — style OR geometry — patches its single instance slot in place;
      // the other rects and ALL polygons are untouched (no re-pack, no
      // re-triangulation). The instance index is the number of rects packed before
      // this one (rects pack in store order) — O(index), no allocation.
      const list = this.regions.list();
      let instanceIndex = 0;
      for (let i = 0; i < res.index; i++) if (list[i].shape === 'rect') instanceIndex++;
      this.regionRenderer.updateRect(instanceIndex, packRectOne(region));
    } else {
      // A polygon edit (style bakes into the vertex colours, so even a restyle
      // rebuilds) touches only the polygon buffers; the rect instances stay put.
      this.rebuildPolygonBuffers();
    }
    this.requestRender();
    return true;
  }

  /** Remove one region by id. Returns whether it existed. */
  removeRegion(id: string): boolean {
    if (!this.regions.remove(id)) return false;
    if (this.hoveredRegionId === id) this.clearRegionHoverState();
    this.rebuildRegionGrid();
    this.rebuildRegionBuffers();
    this.requestRender();
    return true;
  }

  /** Remove all regions. */
  clearRegions(): void {
    if (this.regions.count === 0) return;
    this.regions.clear();
    this.clearRegionHoverState();
    this.rebuildRegionGrid();
    this.rebuildRegionBuffers();
    this.requestRender();
  }

  /**
   * Set the region interaction handlers (click / hover / tooltip), replacing any
   * previously set. A React wrapper can call this each render with fresh closures.
   */
  setRegionHandlers(handlers: RegionHandlers): void {
    this.regionHandlers = handlers;
    // Drop the popup only if it was showing a region tooltip that no longer exists
    // — never a live marker tooltip.
    if (handlers.regionTooltip === undefined && this.popupOwner === 'region') this.hidePopup();
  }

  /** The orientation matrix to apply this frame (identity when North-up is off). */
  private currentOrientation(): Mat2 {
    return this.northUpEnabled && this.wcs !== null ? this.northUpMatrix : IDENTITY_MAT2;
  }

  /** Pan the camera by a drawing-buffer-pixel delta (keyboard arrows), through the
   *  current orientation so arrows move the view in screen directions under North-up. */
  private panByKey(dxScreen: number, dyScreen: number): void {
    const c = panCenter(this.camera, this.currentOrientation(), dxScreen, dyScreen);
    this.camera.setCenter(c.centerX, c.centerY);
    this.markCameraMoved();
    this.requestRender();
  }

  setCenter(x: number, y: number): void {
    this.camera.setCenter(x, y);
    this.markCameraMoved();
    this.requestRender();
  }

  setZoom(zoom: number): void {
    this.camera.setZoom(zoom);
    this.markCameraMoved();
    this.requestRender();
  }

  /** Centre the image and zoom so the whole mosaic is visible. */
  fitToImage(): void {
    this.camera.setCenter(this.nativeW / 2, this.nativeH / 2);
    this.camera.setZoom(this.fitZoom());
    this.markCameraMoved();
    this.requestRender();
  }

  // ---- go-to target (sky-locked crosshair) --------------------------------

  /**
   * Pin the target reticle at a sky (`ra`/`dec`, ICRS deg) or pixel (`x`/`y`,
   * 0-based array) position, or clear it with null. The glyph is drawn in the
   * overlay pass, so it stays registered with the pixels under pan/zoom/North-up
   * and keeps a constant CSS-pixel size; it is included in `exportPNG`.
   *
   * This does NOT move the camera — pair it with `setCenter`/`setZoom` for a
   * "jump to coordinate". A target that cannot be placed (sky position with no
   * WCS, or a non-finite projection) clears it, which `getTarget` reports.
   * A coordinate outside the mosaic is still pinned (see `insideImage`).
   *
   * The target is host chrome, not catalog data: it is never hit-tested and is
   * untouched by `setMarkers`/`clearMarkers`. It survives `setSource` (a band or
   * RGB switch) but not a viewer rebuild, so a host that recreates the viewer
   * re-pushes it after the new one is ready.
   */
  setTarget(target: TargetInput | null): void {
    this.target =
      target === null
        ? null
        : resolveTarget(target, this.wcs, { width: this.nativeW, height: this.nativeH });
    if (this.target === null) this.targetOverlay.setInstances(EMPTY_INSTANCES, 0);
    else this.targetOverlay.setInstances(packOne(targetMarker(this.target)), 1);
    this.requestRender();
  }

  /** The pinned target (resolved world + sky + style), or null when none is set. */
  getTarget(): ResolvedTarget | null {
    return this.target;
  }

  // ---- read-side accessors (deep-links, PNG export, overlays, split-view) --

  /**
   * A read-only snapshot of the camera centre + zoom. Until now the camera state
   * escaped only via the per-frame `onFrame` callback; this exposes it on demand
   * for deep-link/restore, PNG export, a magnifier, and split-view sync. Pair with
   * `setCenter`/`setZoom` to apply a snapshot. See `CameraState`.
   */
  getCameraState(): CameraState {
    return { centerX: this.camera.centerX, centerY: this.camera.centerY, zoom: this.camera.zoom };
  }

  /** The parsed ICRS-TAN WCS (z=0), or null when the manifest carries none or an
   *  unsupported projection. The world (native-pixel) ⇄ sky basis for hosts. */
  getWcs(): TanWcs | null {
    return this.wcs;
  }

  /**
   * Map a client (CSS) coordinate — e.g. `event.clientX/clientY` — to world
   * (native image-pixel) coordinates, accounting for DPR and the current North-up
   * orientation. The inverse of `imageToScreen`. Use for a value/coord readout,
   * region vertices, or hit-testing against the data without reaching into the
   * private camera. World (0,0) is the top-left pixel corner; pixel centres are at
   * half-integers (FITS convention), matching `pixToSky`.
   */
  screenToImage(clientX: number, clientY: number): { x: number; y: number } {
    const b = this.clientToBuffer(clientX, clientY);
    return screenToWorld(this.camera, this.currentOrientation(), b.x, b.y);
  }

  /**
   * Map a world (native image-pixel) coordinate to a client (CSS) coordinate, for
   * positioning a DOM overlay (label, handle) over a data point. The inverse of
   * `screenToImage`; returns viewport-relative client pixels (same frame as a
   * pointer event's `clientX/clientY`).
   */
  imageToScreen(worldX: number, worldY: number): { x: number; y: number } {
    const s = worldToScreen(this.camera, this.currentOrientation(), worldX, worldY);
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: rect.left + s.x / (this.canvas.width / (rect.width || 1)),
      y: rect.top + s.y / (this.canvas.height / (rect.height || 1)),
    };
  }

  /**
   * A serializable snapshot of the current display state (stretch / colormap /
   * mode / North-up). Replay it on another viewer with the matching setters to
   * lock the look across a split view. See `DisplayState`.
   */
  getDisplayState(): DisplayState {
    return {
      stretchMin: this.stretchMin,
      stretchMax: this.stretchMax,
      stretchMode: this.stretchMode,
      channelMin: [this.channelMin[0], this.channelMin[1], this.channelMin[2]],
      channelMax: [this.channelMax[0], this.channelMax[1], this.channelMax[2]],
      bandWeights: this.bandWeights.map((w) => [w[0], w[1], w[2]] as const),
      colormap: this.colormapSpec,
      northUp: this.northUpEnabled,
      mode: this.mode,
    };
  }

  /**
   * Capture the current view as a PNG data URL (at drawing-buffer / device-pixel
   * resolution). Forces a synchronous redraw, then reads the drawing buffer — so
   * markers and any GL overlay compositing into the same canvas are included. This
   * is a plain framebuffer read (not the per-tile value read-back), valid even
   * without `preserveDrawingBuffer` because the read happens in the same task as
   * the draw, before the browser composites. The host triggers the download (e.g.
   * an `<a download>` with the returned URL).
   */
  exportPNG(): string {
    const gl = this.gl;
    this.draw(); // render into the back buffer now and read it before compositing
    const w = this.canvas.width;
    const h = this.canvas.height;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    if (ctx === null) throw new Error('FitsViewer.exportPNG: 2D canvas context unavailable');
    const img = ctx.createImageData(w, h);
    const row = w * 4;
    // GL is y-up; flip rows into the y-down 2D canvas.
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * row;
      img.data.set(pixels.subarray(src, src + row), y * row);
    }
    // The canvas is opaque (alpha:false); force full alpha so the PNG isn't transparent.
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
    ctx.putImageData(img, 0, 0);
    return out.toDataURL('image/png');
  }

  // ---- tool mode (pointer arbitration) ------------------------------------

  /**
   * Install (or clear, with `null`) a pointer tool that pre-empts the default pan
   * + marker-click while active — the shared seam the ruler and any future
   * drag-to-create overlay route through. Switching or clearing a tool cancels any
   * in-flight tool gesture and sets the canvas cursor to the tool's `cursor`
   * (cleared when none). Cursor readout (`onCursor`) and zoom are unaffected. See
   * `PointerTool`.
   */
  setTool(tool: PointerTool | null): void {
    this.activeTool = tool;
    this.toolGesture = false; // a tool switch mid-gesture must not strand the flag
    this.canvas.style.cursor = tool?.cursor ?? '';
  }

  /** The active pointer tool, or null when the default pan/marker-click is in effect. */
  getTool(): PointerTool | null {
    return this.activeTool;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.pointerScheduled) cancelAnimationFrame(this.pointerRaf);
    if (this.idleTimerId !== 0) clearTimeout(this.idleTimerId);
    this.detachHandlers();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.unregisterGauge?.();
    this.unregisterGauge = null;
    for (const m of this.bandManagers) m.destroy();
    this.clearColormapTexture();
    this.overlay.destroy(); // marker program, VAO, instance + quad buffers
    this.targetOverlay.destroy(); // the reticle's own program/VAO/buffers
    this.regionRenderer.destroy(); // rect + polygon programs, VAOs, buffers
    this.popup.destroy(); // remove the popup DOM node
    this.gl.deleteProgram(this.program);
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteBuffer(this.quadBuffer); // deleteVertexArray does not free it
    this.gl.deleteTexture(this.nanTexture);
    // The pyramid is caller-owned and intentionally not destroyed here.
  }

  // ---- sizing / zoom limits ----------------------------------------------

  /**
   * Smallest zoom that still fits the whole image in the viewport, accounting
   * for the current orientation (a rotated image has a larger screen footprint).
   */
  private fitZoom(): number {
    const { spanX, spanY } = orientedImageSpan(
      this.currentOrientation(),
      this.nativeW,
      this.nativeH,
    );
    return Math.min(this.camera.viewportWidth / spanX, this.camera.viewportHeight / spanY);
  }

  /**
   * Recompute the camera zoom limits from the current fit zoom. Zoom-out is
   * bounded at "whole (oriented) mosaic visible"; zoom-in at MAX_NATIVE_ZOOM
   * native pixels — but never below the fit zoom, so a mosaic smaller than the
   * viewport (fit zoom > 16×) still fits instead of pinning at the ceiling.
   */
  private updateZoomLimits(): void {
    const fit = this.fitZoom();
    this.camera.setZoomLimits(fit, Math.max(fit, MAX_NATIVE_ZOOM * this.dpr));
    // Cap the fallback floor at the level shown when fit-to-window. `targetLevel`
    // sees the same perceived (CSS) zoom the draw loop selects on (see the
    // `selectionZoom` note there), so the floor matches the coarsest level the
    // camera can ever reach. Recomputed on every resize/DPR change, so the floor
    // scales with the window and display resolution.
    const selectionFit = this.hiDpiLevels ? fit : fit / this.dpr;
    const floor = targetLevel(selectionFit, this.maxLevel);
    if (floor !== this.displayMaxLevel) {
      this.displayMaxLevel = floor;
      this.primeFloor();
    }
  }

  /**
   * Prefetch and budget-reserve the fit-level floor grid — the coarsest level the
   * viewer ever shows (`displayMaxLevel`). Pinning the whole level (re-acquired
   * every frame in `draw`) guarantees a hole-free fallback no blurrier than the
   * fit-to-window view, and makes the cold open paint at fit resolution directly
   * rather than as a single whole-image blur. Called when the floor level changes
   * (open / resize / DPR) and on `setSource`; `request` is a no-op for tiles that
   * are already resident, so re-calling is cheap. The grid is the whole level, but
   * the floor LEVEL tracks the fit zoom, so its tile count is on the order of the
   * viewport (not the mosaic's native size); each band's budget is raised by exactly
   * that count to keep the working-set headroom (`textureBudget`) constant as it grows.
   */
  private primeFloor(): void {
    const geom = this.geoms.get(this.displayMaxLevel);
    if (geom === undefined) {
      this.floorTiles = [];
      return;
    }
    this.floorTiles = allLevelTiles(geom);
    const budget = this.textureBudget + this.floorTiles.length;
    for (const m of this.bandManagers) {
      m.budget = budget;
      for (const t of this.floorTiles) m.request(this.displayMaxLevel, t.tileX, t.tileY);
    }
  }

  /**
   * Match the drawing buffer to the canvas's displayed size (× devicePixelRatio)
   * and update the camera viewport and zoom limits. Zoom-out is bounded at
   * "whole mosaic visible", zoom-in at MAX_NATIVE_ZOOM native pixels.
   */
  private syncCanvasSize(): void {
    const dpr =
      typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
    this.dpr = dpr;
    const rect = this.canvas.getBoundingClientRect();
    const cssW = rect.width || this.canvas.width || 1;
    const cssH = rect.height || this.canvas.height || 1;
    const bw = Math.max(1, Math.round(cssW * dpr));
    const bh = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== bw) this.canvas.width = bw;
    if (this.canvas.height !== bh) this.canvas.height = bh;
    this.camera.setViewport(bw, bh);
    this.updateZoomLimits();
  }

  // ---- event wiring -------------------------------------------------------

  private attachHandlers(): void {
    // Make the canvas keyboard-focusable (shortcuts target the focused viewer) and
    // suppress the focus ring on the canvas itself (the host can restyle).
    if (!this.canvas.hasAttribute('tabindex')) this.canvas.tabIndex = 0;
    this.canvas.style.outline = 'none';
    this.canvas.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('mouseup', this.onMouseUp);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('mousemove', this.onCanvasMove);
    this.canvas.addEventListener('mouseleave', this.onCanvasLeave);
    this.canvas.addEventListener('keydown', this.onKeyDown);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncCanvasSize();
        this.requestRender();
      });
      this.resizeObserver.observe(this.canvas);
    }
  }

  private detachHandlers(): void {
    this.canvas.removeEventListener('mousedown', this.onMouseDown);
    window.removeEventListener('mousemove', this.onMouseMove);
    window.removeEventListener('mouseup', this.onMouseUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('mousemove', this.onCanvasMove);
    this.canvas.removeEventListener('mouseleave', this.onCanvasLeave);
    this.canvas.removeEventListener('keydown', this.onKeyDown);
    if (this.resizeObserver !== null) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  /** Convert a mouse event's client coords to drawing-buffer pixels. */
  private toBufferCoords(e: MouseEvent): { x: number; y: number } {
    return this.clientToBuffer(e.clientX, e.clientY);
  }

  /** Convert a client (CSS) coordinate to drawing-buffer pixels (dpr-corrected). */
  private clientToBuffer(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left) * (this.canvas.width / (rect.width || 1)),
      y: (clientY - rect.top) * (this.canvas.height / (rect.height || 1)),
    };
  }

  // ---- rendering ----------------------------------------------------------

  private requestRender(): void {
    if (this.destroyed || this.renderScheduled) return;
    this.renderScheduled = true;
    requestAnimationFrame(this.frame);
  }

  /**
   * Note a camera change: clear the idle flag and (re)arm a debounce so the
   * prefetch ring fires only once interaction settles (PREFETCH_IDLE_MS after the
   * last move). The fired timer schedules a frame so the now-idle draw prefetches.
   * Cheap enough to call on every pointer move.
   */
  private markCameraMoved(): void {
    this.cameraIdle = false;
    if (this.idleTimerId !== 0) clearTimeout(this.idleTimerId);
    this.idleTimerId = setTimeout(() => {
      this.idleTimerId = 0;
      if (this.destroyed) return;
      this.cameraIdle = true;
      this.requestRender();
    }, PREFETCH_IDLE_MS);
  }

  private draw(): void {
    const gl = this.gl;
    this.frameCounter++;
    this.frameNow = performance.now();
    // Reset each frame; the tile passes set it when a tile is mid-crossfade so the
    // loop keeps drawing until the fade completes (see end of draw()).
    this.fadeActive = false;
    // One frame clock per band; advance all so each manager's LRU stays in step
    // (a desync would let a band evict tiles its siblings still need to composite).
    for (const m of this.bandManagers) m.frame = this.frameCounter;

    let queuedUploads = 0;

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    // The transfer curve is shared by single-band and RGB (decision D5).
    gl.uniform1i(this.uStretchMode, STRETCH_MODE_IDS[this.stretchMode]);
    // Trilogy softening + luminance saturation (mode 3); inert for other modes.
    gl.uniform1f(this.uTrilogyK, this.trilogyK);
    gl.uniform1f(this.uTrilogyLsat, this.trilogyLsat);
    // Composite color saturation (identity at 1; single-band path ignores it).
    gl.uniform1f(this.uSaturation, this.saturation);
    gl.uniform1f(this.uTemperature, this.temperature);
    // No-data colour: NaN pixels emit this so they occlude the fallback beneath.
    gl.uniform3f(this.uBg, BG_COLOR[0], BG_COLOR[1], BG_COLOR[2]);

    const orient = this.currentOrientation();
    // Under rotation the viewport maps to a rotated world rectangle; intersect
    // its axis-aligned bounding box (from all four corners). This slightly
    // over-selects tiles at the corners — expected, not a correctness issue.
    const bounds = viewportWorldAABB(this.camera, orient);
    // Select levels by perceived (CSS) zoom by default: `camera.zoom` is
    // drawing-buffer px per world px, so on a HiDPI display it runs `dpr`× ahead
    // of what the user sees and would keep z=0 resident far past native. Dividing
    // by dpr drops to coarser levels as soon as the *displayed* image shrinks
    // below native (Leaflet's default). `hiDpiLevels` opts back into full
    // device-pixel crispness. Tile selection is grid-only, so it is identical
    // for every band and computed once.
    const selectionZoom = this.hiDpiLevels ? this.camera.zoom : this.camera.zoom / this.dpr;
    // Defer level switches mid-gesture (see `resolveDisplayLevel`): while the
    // camera is moving the held level is kept and the transform resamples the
    // resident textures, so the displayed noise stays steady; the live level is
    // adopted once `cameraIdle` flips true (same idle delay that gates prefetch).
    const liveLevel = targetLevel(selectionZoom, this.displayMaxLevel);
    const resolved = resolveDisplayLevel(
      liveLevel,
      this.heldLevel,
      this.cameraIdle,
      this.deferLevelSwitch,
      this.displayMaxLevel,
    );
    const level = resolved.level;
    this.heldLevel = resolved.held;
    // Remember this frame's selection so `autoStretch` samples exactly what drew.
    this.lastLevel = level;
    this.lastBounds = bounds;
    const geom = this.geoms.get(level);
    let visibleTileCount = 0;
    if (geom !== undefined) {
      // Center-out order: the draw loops both REQUEST and draw in this order, so
      // the tile under the viewport centre (where the user is looking) is requested
      // and sharpens before the periphery on a viewport burst or fast-pan settle.
      // Drawing disjoint, non-overlapping quads in any order is identical under the
      // alpha-over blend, so reordering changes only load priority, not the frame.
      const tiles = centerOutOrder(
        visibleTiles(geom, bounds),
        geom,
        this.camera.centerX,
        this.camera.centerY,
      );
      const parentLevel = level + 1;
      const parentGeom = level < this.displayMaxLevel ? this.geoms.get(parentLevel) : undefined;
      const parents = parentGeom === undefined ? [] : visibleTiles(parentGeom, bounds);

      // Reserve visible tiles and their parents before prefetching. Otherwise
      // each idle frame can re-request the ring tiles the last frame evicted,
      // keeping the render loop alive. primeFloor budgets the floor separately.
      const parentCost = parentLevel === this.displayMaxLevel ? 0 : parents.length;
      const spare = level === this.displayMaxLevel
        ? Infinity
        : this.textureBudget - tiles.length - parentCost;
      const ring = ringTiles(geom, bounds, PREFETCH_MARGIN, spare);
      const retain = new Set<string>();
      for (const t of tiles) retain.add(tileKey(level, t.tileX, t.tileY));
      for (const t of ring) retain.add(tileKey(level, t.tileX, t.tileY));
      // The displayed level gets per-key filtering even when it is the
      // pinned floor. Preserve its entire grid or the idle retry below
      // would repeatedly request offscreen tiles that we just discarded.
      if (level === this.displayMaxLevel) {
        for (const t of this.floorTiles) retain.add(tileKey(level, t.tileX, t.tileY));
      }
      // Levels whose in-flight fetches this frame still wants: the displayed
      // level (filtered per-key by `retain`), its parent (the Option A prefetch
      // below), the child just left on a one-step zoom-out (its landing tiles
      // still draw as the finer-fallback overlay, and keeping it absorbs level
      // flapping at a zoom threshold), and the pinned floor. Fetches at ANY
      // other level are leftovers from levels a fast multi-level zoom crossed —
      // aborted here (P6b) so they stop competing with the target level for
      // bandwidth and decode-pool slots.
      const keepLevels = [Math.max(0, level - 1), level, level + 1, this.displayMaxLevel];
      for (const m of this.bandManagers) m.cancelExcept(level, retain, keepLevels);

      // Filter before spending this frame's GPU budget on decoded tiles.
      for (const m of this.bandManagers) {
        queuedUploads += m.flushUploads(MAX_UPLOADS_PER_FRAME, this.frameNow);
      }

      visibleTileCount = tiles.length;
      if (this.mode === 'rgb') this.drawRgbTiles(orient, geom, level, tiles);
      else if (this.mode === 'multiband') this.drawMultiBandTiles(orient, geom, level, tiles);
      else this.drawSingleBandTiles(orient, geom, level, tiles);

      // Request the same budgeted margin retained above, throttled during
      // motion and again once idle to keep the edge warm for the next pan.
      const prefetchNow =
        this.cameraIdle || this.frameNow - this.lastPrefetchAt >= PREFETCH_THROTTLE_MS;
      if (prefetchNow) this.lastPrefetchAt = this.frameNow;
      if (prefetchNow) {
        for (const t of ring) {
          for (const m of this.bandManagers) m.request(level, t.tileX, t.tileY);
        }
      }
      // Option A: keep the next-coarser PARENT level warm so a zoom-out lands on
      // already-resident tiles — and so any still-missing target tile falls back
      // on a one-step-coarser ancestor — instead of jumping straight to the pinned
      // fit-level floor (a coarser-than-needed "blocky flash"). Prefetch the parent
      // tiles over the viewport on the same throttle as the ring and re-acquire any
      // resident ones every frame so they survive idle/budget eviction while the
      // user lingers here. The parent level rides in `keepLevels` above, so these
      // prefetches are never cancelled while the camera stays at this level.
      // Skipped at the floor level (its tiles are already pinned, and nothing
      // coarser is ever displayed).
      for (const t of parents) {
        for (const m of this.bandManagers) {
          if (prefetchNow) m.request(parentLevel, t.tileX, t.tileY);
          m.acquire(parentLevel, t.tileX, t.tileY);
        }
      }

      // Warm the finer CHILD level's tile index speculatively once the camera
      // settles, so a subsequent zoom-IN pays only the tile-bytes fetch instead of
      // the file-open + index round trips on top (the per-level first-touch cliff).
      // Idle-only (not throttled): it is a "you paused, prepare to zoom in" hint,
      // and one warmed tile loads the whole child level's index for that supertile.
      // Skipped at native (no finer level).
      if (this.cameraIdle && level > 0) {
        const childLevel = level - 1;
        const childGeom = this.geoms.get(childLevel);
        if (childGeom !== undefined) {
          const span = TILE_SIZE * 2 ** childLevel; // world px per child tile
          const cx = Math.min(
            childGeom.nTilesX - 1,
            Math.max(0, Math.floor(this.camera.centerX / span)),
          );
          const cy = Math.min(
            childGeom.nTilesY - 1,
            Math.max(0, Math.floor(this.camera.centerY / span)),
          );
          for (const m of this.bandManagers) m.warmLevel(childLevel, cx, cy);
        }
      }
    }

    // Pin the whole fit-level floor grid (per band) as the last-resort coarse-to-
    // fine fallback: re-acquiring every floor tile each frame refreshes its
    // last-visible frame so idle/budget eviction never drops it, so a fast pan or
    // zoom into never-visited territory always lands on fit-resolution detail (no
    // hole, and never blurrier than the fit-to-window view). `primeFloor` does the
    // initial fetch (and the re-fetch on a source swap); the `request` here is only
    // a retry for a floor tile whose prime fetch failed, so it is gated on
    // `cameraIdle` rather than re-fired (backoff-free) every interaction frame.
    for (const m of this.bandManagers) {
      for (const t of this.floorTiles) {
        if (this.cameraIdle) m.request(this.displayMaxLevel, t.tileX, t.tileY);
        m.acquire(this.displayMaxLevel, t.tileX, t.tileY);
      }
    }

    for (const m of this.bandManagers) m.evict(MAX_IDLE_FRAMES);

    // Overlays draw on top of the tiles, sharing the oriented transform so they
    // stay registered under pan/zoom and North-up. Regions (world-sized footprints)
    // paint first; markers (point glyphs) paint on top. Each pass binds its own
    // program/VAO; the next frame's tile pass rebinds the tile program/VAO at the
    // top of draw().
    const overlayView = {
      centerX: this.camera.centerX,
      centerY: this.camera.centerY,
      zoom: this.camera.zoom,
      viewportWidth: this.canvas.width,
      viewportHeight: this.canvas.height,
      orient,
      pixelRatio: this.dpr,
    };
    this.regionRenderer.draw(overlayView);
    this.overlay.draw(overlayView);
    // The go-to reticle paints last so it is legible over a dense catalog.
    this.targetOverlay.draw(overlayView);

    if (this.onFrame !== undefined) {
      try {
        this.onFrame({
          frame: this.frameCounter,
          zoom: this.camera.zoom,
          centerX: this.camera.centerX,
          centerY: this.camera.centerY,
          level,
          bounds,
          visibleTileCount,
          northUp: this.northUpEnabled,
        });
      } catch (err) {
        // A telemetry callback must never be able to stop the render loop.
        console.error('FitsViewer: onFrame callback threw:', err);
      }
    }

    // Uploads still queued past this frame's budget: keep drawing to drain them.
    // Coarse-to-fine covers the not-yet-uploaded tiles until they land. A tile
    // mid-crossfade also needs the next frame to advance its alpha ramp.
    if (queuedUploads > 0 || this.fadeActive) this.requestRender();
  }

  /**
   * Single-band tile pass: set the single-band uniforms, then draw each visible
   * tile (or its best coarser ancestor while loading). Byte-identical to the
   * pre-M4 draw loop, operating on the lone band manager.
   */
  private drawSingleBandTiles(
    orient: Mat2,
    geom: LevelGeom,
    level: number,
    tiles: ReadonlyArray<{ tileX: number; tileY: number }>,
  ): void {
    const gl = this.gl;
    gl.uniform1i(this.uMode, 0);
    gl.uniform1f(this.uMin, this.stretchMin);
    gl.uniform1f(this.uMax, this.stretchMax);
    // Colormap LUT lives on texture unit 1; tiles bind to unit 0 in drawTile.
    if (this.colormapTexture !== null) {
      gl.uniform1i(this.uUseColormap, 1);
      gl.uniform1i(this.uColormap, 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.colormapTexture);
    } else {
      gl.uniform1i(this.uUseColormap, 0);
    }
    gl.uniform1i(this.uTile, 0);
    // Restore unit 0 as active (an RGB frame leaves it at TEXTURE3); drawTile
    // binds to whichever unit is active.
    gl.activeTexture(gl.TEXTURE0);

    const mgr = this.bandManagers[0];
    for (const t of tiles) {
      const rect = tileWorldRect(geom, t.tileX, t.tileY);
      const entry = mgr.acquire(level, t.tileX, t.tileY);
      if (entry !== undefined) {
        // Crossfade only when finer detail is resident underneath (zoom-out); a
        // zoom-in / fresh-over-coarse tile hard-cuts in (see `appearOpacity`).
        const op = this.appearOpacity(
          entry.uploadedAt,
          () => finerFallback(level, t.tileX, t.tileY, (l, x, y) => mgr.has(l, x, y)) !== null,
        );
        // While the tile crossfades in, draw its fallback underneath so it
        // dissolves in over the finer detail it covers rather than over the
        // cleared frame. (Hard cuts return op === 1 and skip this.)
        if (op < 1) this.drawSingleBandFallback(orient, mgr, level, t.tileX, t.tileY, rect);
        this.drawTile(orient, rect, entry.texture, 0, 0, 1, 1, op, this.texXf(mgr, level, t.tileX, t.tileY, rect));
        continue;
      }
      // Not resident yet: request it, and fill from the best resident neighbour —
      // a finer level if we just zoomed out, else a coarse ancestor (A: D + A).
      mgr.request(level, t.tileX, t.tileY);
      this.drawSingleBandFallback(orient, mgr, level, t.tileX, t.tileY, rect);
    }
  }

  /**
   * Draw the best resident stand-in for a single-band tile that is missing or
   * still crossfading in, as two opaque layers (coarse-to-fine, painter's order):
   *
   *  1. BASE — the finest resident COARSE ancestor, upscaled to fill the tile.
   *     The pinned coarsest tile is the floor, so this never leaves a hole.
   *  2. OVERLAY — any resident descendants at the nearest FINER level (the detail
   *     the user just left on a zoom-out), drawn crisp at their own world rects on
   *     top of the base. Coverage may be partial: sharp where the finer level
   *     loaded, coarse base showing through the gaps.
   *
   * `acquire` marks every consulted tile visible so the fallback levels are not
   * evicted out from under it the next frame (which would re-open the flash).
   */
  private drawSingleBandFallback(
    orient: Mat2,
    mgr: TileManager,
    level: number,
    tileX: number,
    tileY: number,
    rect: WorldRect,
  ): void {
    const fb = coarserFallback(level, tileX, tileY, this.displayMaxLevel, (l, x, y) => mgr.has(l, x, y));
    if (fb !== null) {
      const fbEntry = mgr.acquire(fb.level, fb.tileX, fb.tileY);
      const fbGeom = this.geoms.get(fb.level);
      if (fbEntry !== undefined && fbGeom !== undefined) {
        const ancestor = tileWorldRect(fbGeom, fb.tileX, fb.tileY);
        const [u0, v0, u1, v1] = fallbackUV(rect, ancestor);
        const xf = this.texXf(mgr, fb.level, fb.tileX, fb.tileY, ancestor);
        this.drawTile(orient, rect, fbEntry.texture, u0, v0, u1, v1, 1, xf);
      }
    }
    const finer = finerFallback(level, tileX, tileY, (l, x, y) => mgr.has(l, x, y));
    if (finer !== null) {
      const fGeom = this.geoms.get(finer.level);
      if (fGeom !== undefined) {
        for (const ft of finer.tiles) {
          const fe = mgr.acquire(ft.level, ft.tileX, ft.tileY);
          if (fe === undefined) continue; // raced an eviction; skip this sub-tile
          const fRect = tileWorldRect(fGeom, ft.tileX, ft.tileY);
          const xf = this.texXf(mgr, ft.level, ft.tileX, ft.tileY, fRect);
          this.drawTile(orient, fRect, fe.texture, 0, 0, 1, 1, 1, xf);
        }
      }
    }
  }

  /**
   * Appearance alpha in [0,1] for a freshly-resident tile uploaded at `uploadedAt`
   * (wall-clock ms). HARD-CUTS (returns 1 immediately) in the common cases — a
   * zoom-IN to a finer level, or a fresh load over a coarse ancestor — so sharp
   * detail snaps in cleanly instead of dissolving (a dissolve blends two
   * different-σ images, which reads as the noise "melting" the deferral was added
   * to avoid). It keeps the crossfade ONLY when finer detail is resident
   * underneath (`hasFinerUnderneath`), i.e. a zoom-OUT level switch where the
   * incoming coarse tile replaces sharper content and a hard cut would pop —
   * matching CARTA, which hard-cuts everything else. `fadeActive` is flagged only
   * while actually ramping, so a hard cut never spins an extra frame. The cheap
   * time check short-circuits before the `hasFinerUnderneath` probe once the fade
   * window (or a disabled fade) has elapsed, so steady-state frames pay nothing.
   */
  private appearOpacity(uploadedAt: number, hasFinerUnderneath: () => boolean): number {
    if (this.crossfadeMs <= 0) return 1;
    const op = (this.frameNow - uploadedAt) / this.crossfadeMs;
    if (op >= 1) return 1;
    if (!hasFinerUnderneath()) return 1; // hard cut: zoom-in / fresh-over-coarse
    this.fadeActive = true;
    return op > 0 ? op : 0;
  }

  /**
   * RGB composite tile pass (decisions D7/D8). Tile selection is grid-only, so
   * the visible tiles are shared by all three bands. For each tile, draw from
   * the finest level at which the composite is READY across R, G, AND B (the
   * vertex shader's single shared UV forces one source level + sub-rect across
   * channels); request the target tile from every band; draw nothing for the
   * tile if no level is ready yet (common-level-hold). "Ready" is
   * `compositeResidency`: every band resident OR permanently absent (a coverage
   * gap — its slot binds the 1×1 NaN stand-in, which the shader's D8 rule turns
   * into zero contribution), with at least one band resident — so a filter that
   * simply has no data over a region cannot pin the whole composite at the
   * coarsest level where all three overlap. The all-three-NaN→background rule
   * (D8) lives in the fragment shader.
   */
  private drawRgbTiles(
    orient: Mat2,
    geom: LevelGeom,
    level: number,
    tiles: ReadonlyArray<{ tileX: number; tileY: number }>,
  ): void {
    const gl = this.gl;
    gl.uniform1i(this.uMode, 1);
    gl.uniform3f(this.uMinRGB, this.channelMin[0], this.channelMin[1], this.channelMin[2]);
    gl.uniform3f(this.uMaxRGB, this.channelMax[0], this.channelMax[1], this.channelMax[2]);
    // Sampler units: R→0, G→2, B→3 (the colormap keeps unit 1, unused here). An
    // UNSET sampler2D defaults to unit 0, so G and B MUST be assigned explicitly
    // or they would both sample the R texture.
    gl.uniform1i(this.uTile, 0);
    gl.uniform1i(this.uTileG, 2);
    gl.uniform1i(this.uTileB, 3);

    for (const t of tiles) {
      const rect = tileWorldRect(geom, t.tileX, t.tileY);
      // Drive every band toward the target tile (a no-op for an absent band).
      for (const m of this.bandManagers) m.request(level, t.tileX, t.tileY);
      const ct = this.compositeTile(level, t.tileX, t.tileY);
      // No band ever has data here: genuine no-data, background shows through.
      if (ct === 'empty') continue;
      if (ct !== 'pending') {
        // Fade from the newest resident upload (when the composite became
        // drawable), and only when finer composite-ready detail is underneath.
        const op = this.appearOpacity(
          ct.newest,
          () =>
            finerFallback(level, t.tileX, t.tileY, (l, x, y) =>
              this.compositeCovered(l, x, y),
            ) !== null,
        );
        if (op < 1) this.drawRgbFallback(orient, level, t.tileX, t.tileY, rect);
        this.drawTileRGB(
          orient,
          rect,
          ct.textures[0],
          ct.textures[1],
          ct.textures[2],
          0,
          0,
          1,
          1,
          op,
          this.compositeXf(level, t.tileX, t.tileY, ct.textures),
        );
        continue;
      }
      // Some band is still loading: best ready neighbour (a finer ready level,
      // else a coarse ready ancestor). Draws nothing if no level is ready
      // (common-level-hold).
      this.drawRgbFallback(orient, level, t.tileX, t.tileY, rect);
    }
  }

  /**
   * Draw the best resident RGB stand-in for a composite tile missing at the
   * target level (or crossfading in), as two layers (coarse base + finer overlay)
   * exactly like `drawSingleBandFallback`. The shader exposes a single shared UV,
   * so all three channels must sample one COMMON source level + sub-rect per draw:
   * the base is the finest COARSE level at which the composite is ready
   * (`compositeTile` — resident or permanently absent per band, ≥1 resident;
   * absent bands bind the NaN stand-in), the overlay is the composite-ready
   * descendants at the nearest finer level. The target level is excluded from the
   * base (fromLevel `level + 1`) — its ready case is the caller's, and a fade
   * base must differ from the target. `acquire` (inside `compositeTile`) marks
   * consulted tiles visible (cross-band eviction guard).
   */
  private drawRgbFallback(
    orient: Mat2,
    level: number,
    tileX: number,
    tileY: number,
    rect: WorldRect,
  ): void {
    // Coarse base: finest level strictly above the target ready across bands.
    const common = commonResidentLevel(
      level,
      tileX,
      tileY,
      this.displayMaxLevel,
      (l, x, y) => this.compositeReady(l, x, y),
      level + 1,
    );
    if (common !== null) {
      const ct = this.compositeTile(common.level, common.tileX, common.tileY);
      const fbGeom = this.geoms.get(common.level);
      if (ct !== 'empty' && ct !== 'pending' && fbGeom !== undefined) {
        const ancestor = tileWorldRect(fbGeom, common.tileX, common.tileY);
        const [u0, v0, u1, v1] = fallbackUV(rect, ancestor);
        this.drawTileRGB(
          orient,
          rect,
          ct.textures[0],
          ct.textures[1],
          ct.textures[2],
          u0,
          v0,
          u1,
          v1,
          1,
          this.compositeXf(common.level, common.tileX, common.tileY, ct.textures),
        );
      }
    }
    // Finer overlay: composite-ready descendants (partial coverage OK).
    const finer = finerFallback(level, tileX, tileY, (l, x, y) =>
      this.compositeCovered(l, x, y),
    );
    if (finer !== null) {
      const fGeom = this.geoms.get(finer.level);
      if (fGeom !== undefined) {
        for (const ft of finer.tiles) {
          const ct = this.compositeTile(ft.level, ft.tileX, ft.tileY);
          if (ct === 'empty' || ct === 'pending') continue; // raced an eviction; skip
          const fRect = tileWorldRect(fGeom, ft.tileX, ft.tileY);
          this.drawTileRGB(
            orient,
            fRect,
            ct.textures[0],
            ct.textures[1],
            ct.textures[2],
            0,
            0,
            1,
            1,
            1,
            this.compositeXf(ft.level, ft.tileX, ft.tileY, ct.textures),
          );
        }
      }
    }
  }

  /**
   * Draw a world rectangle textured by `texture` over the [u0,v0]-[u1,v1]
   * sub-rect, under orientation `orient`. The four destination corners are
   * transformed individually so a rotated/flipped orientation draws a rotated
   * quad (not just an axis-aligned rect).
   */
  private drawTile(
    orient: Mat2,
    rect: WorldRect,
    texture: WebGLTexture,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    opacity: number,
    xf: readonly [number, number, number, number],
  ): void {
    const gl = this.gl;
    const p00 = this.worldToNdc(orient, rect.x0, rect.y0);
    const p10 = this.worldToNdc(orient, rect.x1, rect.y0);
    const p01 = this.worldToNdc(orient, rect.x0, rect.y1);
    const p11 = this.worldToNdc(orient, rect.x1, rect.y1);
    gl.uniform2f(this.uP00, p00.x, p00.y);
    gl.uniform2f(this.uP10, p10.x, p10.y);
    gl.uniform2f(this.uP01, p01.x, p01.y);
    gl.uniform2f(this.uP11, p11.x, p11.y);
    gl.uniform4f(this.uUV, u0, v0, u1, v1);
    gl.uniform4f(this.uBandXf, xf[0], xf[1], xf[2], xf[3]);
    gl.uniform1f(this.uOpacity, opacity);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Draw one composite tile from three same-grid band textures (RGB mode). The
   * destination quad and the single shared UV are computed exactly as `drawTile`
   * (same grid ⟹ identical for all three channels); R/G/B bind to texture units
   * 0/2/3 to match the sampler uniforms set in `drawRgbTiles`. Leaves unit 3 as
   * the active unit — the single-band pass re-activates unit 0 before drawing.
   */
  private drawTileRGB(
    orient: Mat2,
    rect: WorldRect,
    texR: WebGLTexture,
    texG: WebGLTexture,
    texB: WebGLTexture,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    opacity: number,
    xf: Float32Array,
  ): void {
    const gl = this.gl;
    const p00 = this.worldToNdc(orient, rect.x0, rect.y0);
    const p10 = this.worldToNdc(orient, rect.x1, rect.y0);
    const p01 = this.worldToNdc(orient, rect.x0, rect.y1);
    const p11 = this.worldToNdc(orient, rect.x1, rect.y1);
    gl.uniform2f(this.uP00, p00.x, p00.y);
    gl.uniform2f(this.uP10, p10.x, p10.y);
    gl.uniform2f(this.uP01, p01.x, p01.y);
    gl.uniform2f(this.uP11, p11.x, p11.y);
    gl.uniform4f(this.uUV, u0, v0, u1, v1);
    gl.uniform4fv(this.uBandXf, xf);
    gl.uniform1f(this.uOpacity, opacity);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texR);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, texG);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, texB);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // ---- weighted multi-band trilogy compositing ----------------------------

  /** The texture unit band `i` binds to: 0, then 2, 3, 4… (unit 1 = colormap LUT,
   *  unused in a composite). `unitForBand(0..2)` is exactly the RGB 0/2/3 map. */
  private unitForBand(i: number): number {
    return i === 0 ? 0 : i + 1;
  }

  /** Per-band trilogy levels for the multiband shader, or a benign default set
   *  during the transient between `setSource` and the host's `applyTrilogy`. */
  private effectiveBandLevels(): TrilogyLevels[] {
    const n = this.bandManagers.length;
    if (this.bandLevels.length === n) return this.bandLevels;
    const fallback: TrilogyLevels[] = [];
    for (let i = 0; i < n; i++) fallback.push({ x0: 0, x1: 0, x2: 1, k: DEFAULT_TRILOGY_K });
    return fallback;
  }

  /**
   * Weighted multi-band trilogy tile pass (the faithful composite). Mirrors
   * `drawRgbTiles` generalized to N bands: tile selection is grid-only (shared by
   * all bands), each band is driven toward the target tile and acquired
   * unconditionally (so a band that is ahead cannot evict a tile its laggards
   * still need), and the tile draws when the composite is READY at a common level
   * (`compositeTile`: every band resident or permanently absent — an absent
   * band's slot binds the 1×1 NaN stand-in — with at least one resident, so
   * partial filter coverage cannot pin the composite at the coarsest level every
   * band happens to share). Per-band weights + trilogy levels + the
   * host-precomputed Σ weights ride in uniform arrays; the
   * all-bands-NaN→background rule (D8) lives in the shader.
   */
  private drawMultiBandTiles(
    orient: Mat2,
    geom: LevelGeom,
    level: number,
    tiles: ReadonlyArray<{ tileX: number; tileY: number }>,
  ): void {
    const gl = this.gl;
    const n = this.bandManagers.length;
    gl.uniform1i(this.uMode, 2);
    gl.uniform1i(this.uNBands, n);

    const units = new Int32Array(n);
    const weights = new Float32Array(n * 3);
    const x0 = new Float32Array(n);
    const x2 = new Float32Array(n);
    const k = new Float32Array(n);
    const levels = this.effectiveBandLevels();
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let i = 0; i < n; i++) {
      units[i] = this.unitForBand(i);
      const w = this.bandWeights[i] ?? [0, 0, 0];
      weights[i * 3] = w[0];
      weights[i * 3 + 1] = w[1];
      weights[i * 3 + 2] = w[2];
      sumR += w[0];
      sumG += w[1];
      sumB += w[2];
      x0[i] = levels[i].x0;
      x2[i] = levels[i].x2;
      k[i] = levels[i].k;
    }
    gl.uniform1iv(this.uBand, units);
    gl.uniform3fv(this.uWeight, weights);
    gl.uniform1fv(this.uBx0, x0);
    gl.uniform1fv(this.uBx2, x2);
    gl.uniform1fv(this.uBk, k);
    gl.uniform3f(this.uWeightSum, sumR, sumG, sumB);

    for (const t of tiles) {
      const rect = tileWorldRect(geom, t.tileX, t.tileY);
      // Drive every band toward the target tile (a no-op for an absent band).
      for (const m of this.bandManagers) m.request(level, t.tileX, t.tileY);
      const ct = this.compositeTile(level, t.tileX, t.tileY);
      // No band ever has data here: genuine no-data, background shows through.
      if (ct === 'empty') continue;
      if (ct !== 'pending') {
        const op = this.appearOpacity(
          ct.newest,
          () =>
            finerFallback(level, t.tileX, t.tileY, (l, x, y) =>
              this.compositeCovered(l, x, y),
            ) !== null,
        );
        if (op < 1) this.drawMultiBandFallback(orient, level, t.tileX, t.tileY, rect);
        const xf = this.compositeXf(level, t.tileX, t.tileY, ct.textures);
        this.drawTileMultiBand(orient, rect, ct.textures, 0, 0, 1, 1, op, xf);
        continue;
      }
      this.drawMultiBandFallback(orient, level, t.tileX, t.tileY, rect);
    }
  }

  /**
   * Best resident stand-in for a multiband tile missing at the target level (or
   * crossfading in): a coarse base from the finest composite-ready level plus a
   * finer overlay of composite-ready descendants — the N-band generalization of
   * `drawRgbFallback`. The shader's single shared UV forces one common source
   * level + sub-rect across bands. Draws nothing if no level is ready
   * (common-level-hold).
   */
  private drawMultiBandFallback(
    orient: Mat2,
    level: number,
    tileX: number,
    tileY: number,
    rect: WorldRect,
  ): void {
    const common = commonResidentLevel(
      level,
      tileX,
      tileY,
      this.displayMaxLevel,
      (l, x, y) => this.compositeReady(l, x, y),
      level + 1,
    );
    if (common !== null) {
      const fbGeom = this.geoms.get(common.level);
      const ct = this.compositeTile(common.level, common.tileX, common.tileY);
      if (ct !== 'empty' && ct !== 'pending' && fbGeom !== undefined) {
        const ancestor = tileWorldRect(fbGeom, common.tileX, common.tileY);
        const [u0, v0, u1, v1] = fallbackUV(rect, ancestor);
        const xf = this.compositeXf(common.level, common.tileX, common.tileY, ct.textures);
        this.drawTileMultiBand(orient, rect, ct.textures, u0, v0, u1, v1, 1, xf);
      }
    }
    const finer = finerFallback(level, tileX, tileY, (l, x, y) =>
      this.compositeCovered(l, x, y),
    );
    if (finer !== null) {
      const fGeom = this.geoms.get(finer.level);
      if (fGeom !== undefined) {
        for (const ft of finer.tiles) {
          const ct = this.compositeTile(ft.level, ft.tileX, ft.tileY);
          if (ct === 'empty' || ct === 'pending') continue; // raced an eviction; skip
          const fRect = tileWorldRect(fGeom, ft.tileX, ft.tileY);
          const xf = this.compositeXf(ft.level, ft.tileX, ft.tileY, ct.textures);
          this.drawTileMultiBand(orient, fRect, ct.textures, 0, 0, 1, 1, 1, xf);
        }
      }
    }
  }

  /**
   * The composite state of one tile across every band, acquiring each band
   * unconditionally (no short-circuit) so the cross-band eviction guard marks
   * every consulted tile visible this frame. Returns, per `compositeResidency`:
   *
   *  - `'pending'` — some band is still loading (hold; draw a fallback instead);
   *  - `'empty'`   — every band is permanently absent (genuine no-data);
   *  - otherwise READY: the N band textures in band order — the 1×1 NaN
   *    stand-in (`nanTexture`) filling each permanently-absent band's slot, so
   *    the slot count always matches the sampler unit map — plus the newest
   *    resident upload time (the crossfade-in start).
   */
  private compositeTile(
    level: number,
    tileX: number,
    tileY: number,
  ): { textures: WebGLTexture[]; newest: number } | 'pending' | 'empty' {
    const states: BandTileState[] = [];
    const textures: WebGLTexture[] = [];
    let newest = 0;
    for (const m of this.bandManagers) {
      const e = m.acquire(level, tileX, tileY);
      if (e !== undefined) {
        states.push('resident');
        textures.push(e.texture);
        newest = Math.max(newest, e.uploadedAt);
      } else if (m.absent(level, tileX, tileY)) {
        states.push('absent');
        textures.push(this.nanTexture);
      } else {
        states.push('loading');
        textures.push(this.nanTexture); // placeholder; discarded on 'pending'
      }
    }
    const status = compositeResidency(states);
    if (status === 'ready') return { textures, newest };
    return status === 'empty' ? 'empty' : 'pending';
  }

  /**
   * Non-acquiring composite-readiness probe (`has`/`absent` only) for the
   * `finerFallback` / `appearOpacity` walks, which may test many descendant
   * tiles per frame: whether every band has the tile resident or permanently
   * absent, with at least one resident. The draw path re-checks via
   * `compositeTile` (which acquires) before actually drawing.
   */
  private compositeCovered(level: number, tileX: number, tileY: number): boolean {
    let resident = 0;
    for (const m of this.bandManagers) {
      if (m.has(level, tileX, tileY)) resident++;
      else if (!m.absent(level, tileX, tileY)) return false;
    }
    return resident > 0;
  }

  /** `compositeTile` as a boolean (the `commonResidentLevel` callback): ready to
   *  draw at this tile, acquiring every band (cross-band eviction guard). */
  private compositeReady(level: number, tileX: number, tileY: number): boolean {
    const ct = this.compositeTile(level, tileX, tileY);
    return ct !== 'empty' && ct !== 'pending';
  }

  /**
   * Draw one composite tile from N same-grid band textures (multiband mode).
   * Destination quad + the single shared UV are computed exactly as `drawTile`
   * (same grid ⟹ identical for every band); band `i` binds to `unitForBand(i)` to
   * match the `u_band` sampler array set in `drawMultiBandTiles`.
   */
  private drawTileMultiBand(
    orient: Mat2,
    rect: WorldRect,
    textures: readonly WebGLTexture[],
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    opacity: number,
    xf: Float32Array,
  ): void {
    const gl = this.gl;
    const p00 = this.worldToNdc(orient, rect.x0, rect.y0);
    const p10 = this.worldToNdc(orient, rect.x1, rect.y0);
    const p01 = this.worldToNdc(orient, rect.x0, rect.y1);
    const p11 = this.worldToNdc(orient, rect.x1, rect.y1);
    gl.uniform2f(this.uP00, p00.x, p00.y);
    gl.uniform2f(this.uP10, p10.x, p10.y);
    gl.uniform2f(this.uP01, p01.x, p01.y);
    gl.uniform2f(this.uP11, p11.x, p11.y);
    gl.uniform4f(this.uUV, u0, v0, u1, v1);
    gl.uniform4fv(this.uBandXf, xf);
    gl.uniform1f(this.uOpacity, opacity);
    for (let i = 0; i < textures.length; i++) {
      gl.activeTexture(gl.TEXTURE0 + this.unitForBand(i));
      gl.bindTexture(gl.TEXTURE_2D, textures[i]);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Band `m`'s texcoord transform for a draw whose shared texcoord spans the
   * reference tile `(level, tileX, tileY)` with world rect `src`
   * (`bandTexTransform`): the exact identity for a band on the reference grid, a
   * sub-rectangle of a coarser nested band's texture otherwise.
   */
  private texXf(
    m: TileManager,
    level: number,
    tileX: number,
    tileY: number,
    src: WorldRect,
  ): readonly [number, number, number, number] {
    const tex = m.textureFrame(level, tileX, tileY);
    return tex === null ? IDENTITY_TEX_TRANSFORM : bandTexTransform(src, tex);
  }

  /**
   * Per-channel transforms (`u_bandXf`, 4 floats per band) for a composite drawn
   * from reference tile `(level, tileX, tileY)` with `textures` bound in band
   * order; the 1×1 NaN stand-in of an absent band takes the identity. Written
   * into a reused scratch buffer — consume before the next call.
   */
  private compositeXf(
    level: number,
    tileX: number,
    tileY: number,
    textures: readonly WebGLTexture[],
  ): Float32Array {
    const n = this.bandManagers.length;
    const geom = this.geoms.get(level);
    const src = geom !== undefined ? tileWorldRect(geom, tileX, tileY) : null;
    for (let i = 0; i < n; i++) {
      const xf =
        src === null || textures[i] === this.nanTexture
          ? IDENTITY_TEX_TRANSFORM
          : this.texXf(this.bandManagers[i]!, level, tileX, tileY, src);
      this.xfScratch[i * 4] = xf[0];
      this.xfScratch[i * 4 + 1] = xf[1];
      this.xfScratch[i * 4 + 2] = xf[2];
      this.xfScratch[i * 4 + 3] = xf[3];
    }
    return this.xfScratch.subarray(0, n * 4);
  }

  /**
   * World pixel -> NDC. Delegates to the pure `projectWorldToNdc` (the single
   * source of truth the marker vertex shader transcribes). `camera.viewportWidth/
   * Height` equal `canvas.width/height` — `syncCanvasSize` keeps them in sync — so
   * this is identical to dividing by the canvas backing-store size.
   */
  private worldToNdc(orient: Mat2, worldX: number, worldY: number): { x: number; y: number } {
    return projectWorldToNdc(this.camera, orient, worldX, worldY);
  }

  /** Whether any pointer-driven callback is registered (cursor readout or hover). */
  private pointerInterest(): boolean {
    return (
      this.onCursor !== undefined ||
      this.markerHandlers.onMarkerHover !== undefined ||
      this.markerHandlers.markerTooltip !== undefined ||
      this.regionHandlers.onRegionHover !== undefined ||
      this.regionHandlers.regionTooltip !== undefined
    );
  }

  private schedulePointer(): void {
    if (this.destroyed || this.pointerScheduled) return;
    this.pointerScheduled = true;
    this.pointerRaf = requestAnimationFrame(this.pointerFrame);
  }

  /**
   * Topmost marker under a drawing-buffer point, or null. Broad phase: the
   * world-space grid (radius from the largest glyph, dpr-corrected). Narrow phase:
   * the exact screen-space per-glyph test in `pickMarker`. Picking cost scales
   * with candidates near the cursor, which the grid keeps small for typical
   * marker sizes.
   */
  private hitTest(bufX: number, bufY: number): ResolvedMarker | null {
    if (this.markers.count === 0) return null;
    const orient = this.currentOrientation();
    const world = screenToWorld(this.camera, orient, bufX, bufY);
    const radius = broadPhaseWorldRadius(this.markers.maxSize, this.dpr, this.camera.zoom);
    const candidates = this.grid.query(world.x, world.y, radius);
    return pickMarker(candidates, this.markers.list(), this.camera, orient, bufX, bufY, this.dpr);
  }

  /**
   * Topmost region whose footprint contains a drawing-buffer point, or null.
   * Broad phase: the region grid over centres, queried with the store's max
   * bound-radius (so a large region is never culled). Narrow phase: an exact
   * point-in-area test in world space (`pickRegion`) — orientation/zoom-free.
   */
  private regionHitTest(bufX: number, bufY: number): ResolvedRegion | null {
    if (this.regions.count === 0) return null;
    const world = screenToWorld(this.camera, this.currentOrientation(), bufX, bufY);
    const candidates = this.regionGrid.query(world.x, world.y, this.regions.maxBoundRadius);
    return pickRegion(candidates, this.regions.list(), world.x, world.y);
  }

  /** Once-per-frame: emit the cursor readout and the marker hover/tooltip. */
  private processPointer(): void {
    const p = this.pendingPointer;
    if (p === null) return;
    const orient = this.currentOrientation();
    const world = screenToWorld(this.camera, orient, p.bufX, p.bufY);
    const insideImage =
      world.x >= 0 && world.x < this.nativeW && world.y >= 0 && world.y < this.nativeH;
    let ra: number | null = null;
    let dec: number | null = null;
    if (this.wcs !== null) {
      const sky = pixToSky(this.wcs, world.x, world.y);
      ra = sky.ra;
      dec = sky.dec;
    }

    // Data value(s) under the cursor — sampled from the DISPLAYED level (its tiles
    // are RAM-resident because the frame just drew them), so this is a synchronous,
    // fetch-free peek that never kicks a load. `null` per band when not resident /
    // outside the image; `NaN` for a resident no-data pixel.
    // Each band reads its OWN pyramid at its own level: a nested coarser band
    // (offset k) at `max(0, level - k)`, located through its level geometry on the
    // reference world grid — so the value is the band pixel drawn under the cursor
    // (the coarse native pixel itself whenever the display is finer than it).
    const level = this.lastLevel;
    const bandLevels = this.bandManagers.map((m) => Math.max(0, level - m.levelOffset));
    const values: Array<number | null> = this.bandPyramids.map((pyr, i) => {
      if (!insideImage) return null;
      const bl = bandLevels[i]!;
      const geom = this.bandManagers[i]?.worldGeom(bl);
      const loc = geom !== undefined ? worldPixelToTileIndex(geom, world.x, world.y) : null;
      if (loc === null) return null;
      const tile = pyr.peekTile(bl, loc.tileX, loc.tileY);
      if (tile === undefined || loc.index >= tile.length) return null;
      return tile[loc.index]!;
    });
    const value: number | null = values[0] ?? null;

    const marker = this.hitTest(p.bufX, p.bufY);
    const region = this.regionHitTest(p.bufX, p.bufY);

    this.onCursor?.({
      worldX: world.x,
      worldY: world.y,
      ra,
      dec,
      insideImage,
      values,
      value,
      level,
      bandLevels,
      native: (bandLevels[0] ?? level) === 0,
      marker,
      region,
    });

    // Marker hover fires only when the topmost marker changes.
    const id = marker?.id ?? null;
    if (id !== this.hoveredId) {
      this.hoveredId = id;
      this.markerHandlers.onMarkerHover?.(marker === null ? null : this.buildMarkerEvent(marker, p.event));
    }
    // Region hover is an independent channel, firing on topmost-region change.
    const rid = region?.id ?? null;
    if (rid !== this.hoveredRegionId) {
      this.hoveredRegionId = rid;
      this.regionHandlers.onRegionHover?.(region === null ? null : this.buildRegionEvent(region, p.event));
    }

    // One shared popup: a marker tooltip wins over a region tooltip (markers paint
    // on top), but a marker that declines a tooltip (returns null) falls THROUGH to
    // the region under it rather than blanking it.
    const mTip = this.markerHandlers.markerTooltip;
    const rTip = this.regionHandlers.regionTooltip;
    let content: string | HTMLElement | null = null;
    let owner: 'marker' | 'region' | null = null;
    if (marker !== null && mTip !== undefined) {
      content = mTip(marker);
      if (content !== null) owner = 'marker';
    }
    if (content === null && region !== null && rTip !== undefined) {
      content = rTip(region);
      if (content !== null) owner = 'region';
    }
    if (content !== null) {
      this.popup.show(content, p.event.clientX, p.event.clientY);
      this.popupOwner = owner;
    } else {
      this.hidePopup();
    }
  }

  /**
   * A pointer event's world position + canvas-relative CSS position — the shared
   * geometry both overlay event builders (marker + region) need. One
   * `getBoundingClientRect` + projection, so a DPR/border fix lives in one place.
   */
  private pointerGeom(e: MouseEvent): { worldX: number; worldY: number; screenX: number; screenY: number } {
    const rect = this.canvas.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;
    const bufX = cssX * (this.canvas.width / (rect.width || 1));
    const bufY = cssY * (this.canvas.height / (rect.height || 1));
    const world = screenToWorld(this.camera, this.currentOrientation(), bufX, bufY);
    return { worldX: world.x, worldY: world.y, screenX: cssX, screenY: cssY };
  }

  private buildMarkerEvent(marker: ResolvedMarker, e: MouseEvent): MarkerEvent {
    return { marker, ...this.pointerGeom(e), originalEvent: e };
  }

  private buildRegionEvent(region: ResolvedRegion, e: MouseEvent): RegionEvent {
    return { region, ...this.pointerGeom(e), originalEvent: e };
  }

  /** Hide the shared popup and forget who owned it. */
  private hidePopup(): void {
    this.popup.hide();
    this.popupOwner = null;
  }

  /** Drop any active region hover (mirror of `clearHoverState` for regions). Only
   *  hides the shared popup if it is showing a REGION tooltip, so a region mutation
   *  never tears down an active marker tooltip. */
  private clearRegionHoverState(): void {
    if (this.hoveredRegionId !== null) {
      this.hoveredRegionId = null;
      this.regionHandlers.onRegionHover?.(null);
    }
    if (this.popupOwner === 'region') this.hidePopup();
  }

  /**
   * Drop any active hover: emit the leave (so a host tracking the hovered marker
   * clears its highlight) and hide the popup. Called on cursor-leave and whenever
   * the hovered marker may have been removed (set/remove/clear) without a pointer
   * move that would otherwise re-evaluate the hover in `processPointer`.
   */
  private clearHoverState(): void {
    if (this.hoveredId !== null) {
      this.hoveredId = null;
      this.markerHandlers.onMarkerHover?.(null);
    }
    // Only hide the shared popup if it is showing a MARKER tooltip, so a marker
    // mutation never tears down an active region tooltip.
    if (this.popupOwner === 'marker') this.hidePopup();
  }

  private rebuildGrid(): void {
    this.grid = new GridIndex(this.markers.list());
  }

  private rebuildOverlayBuffer(): void {
    this.overlay.setInstances(packInstances(this.markers.list()), this.markers.count);
  }

  private rebuildRegionGrid(): void {
    // The grid indexes region CENTRES; the broad phase queries with the store's
    // max bound-radius so a body-overlapping-cursor region is never culled.
    this.regionGrid = new GridIndex(
      this.regions.list().map((r) => ({ x: r.centerX, y: r.centerY })),
    );
  }

  private rebuildRegionBuffers(): void {
    this.rebuildRectBuffer();
    this.rebuildPolygonBuffers();
  }

  private rebuildRectBuffer(): void {
    const rects = this.regions.rects().map((r) => r.rect);
    this.regionRenderer.setRects(packRects(rects), rects.length);
  }

  private rebuildPolygonBuffers(): void {
    const polys = this.regions.polygons().map((p) => p.polygon);
    this.regionRenderer.setPolygons(buildPolygonFill(polys), buildPolygonStroke(polys));
  }
}
