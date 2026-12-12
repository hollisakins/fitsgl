/**
 * Phase 3 — WebGL2 viewer public API.
 *
 * `FitsViewer` is the entry point: hand it a canvas and a Phase 2b `TilePyramid`
 * and it renders the mosaic with pan/zoom and linear stretch. The camera and
 * tile-selection helpers are exported for advanced use and testing.
 */

export { FitsViewer } from './viewer.js';
export type {
  FitsViewerOptions,
  ViewerFrameInfo,
  CursorInfo,
  AutoStretchResult,
  BandHistogram,
  VisibleHistogram,
  CameraState,
  DisplayState,
  PointerTool,
  ToolPoint,
} from './viewer.js';

// Percentile auto-stretch + histogram math (M5), promoted from the demo (decision D11).
export { percentileRange, histogram, PERCENTILE_SAMPLE_CAP } from './auto-stretch.js';

// M4 — render-source model (single band, or three same-grid bands) + the pure
// grid-compatibility guard (GL-free, so it unit-tests under Node).
export {
  isRenderSource,
  normalizeSource,
  manifestGridSpec,
  geomsEqual,
  isCompatibleGrid,
} from './render-source.js';
export type {
  RenderSource,
  SingleBandSource,
  RgbSource,
  MultiBandSource,
  WeightedBand,
  NormalizedSource,
} from './render-source.js';

export { Camera } from './camera.js';
export type { Point, WorldBounds } from './camera.js';

// Display modes (M1): stretch curves + bundled colormaps for single-band view.
export { STRETCH_MODES, isStretchMode, applyStretch, applySaturation, applyTemperature, TEMPERATURE_GAIN } from './stretch.js';
export type { StretchMode } from './stretch.js';
// Trilogy stretch: the pure level-determination math + its precomputed-stats type,
// for a host driving a faithful, color-preserving trilogy from its own data.
export {
  trilogyCurve,
  solveTrilogyK,
  saturationValue,
  trilogyLevels,
  combineTrilogyLuminance,
  trilogyLevelsForBands,
  rainbowWeights,
  hsvToRgb,
  weightedTrilogyPixel,
  MAX_BANDS,
  DEFAULT_TRILOGY_PARAMS,
  DEFAULT_TRILOGY_K,
} from './stretch.js';
export type {
  TrilogyStats,
  TrilogyParams,
  TrilogyLevels,
  TrilogyLuminance,
  BandWeight,
} from './stretch.js';
export { COLORMAP_NAMES, COLORMAP_SIZE, isColormapName, colormapRGB } from './colormaps.js';
export type { ColormapName, ColormapLUT } from './colormaps.js';

export {
  TileManager,
  targetLevel,
  visibleTiles,
  coarserFallback,
  commonResidentLevel,
  finerFallback,
  FINER_FALLBACK_MAX_DEPTH,
  selectEvictions,
  buildLevelGeoms,
  tileWorldRect,
  tilePixelDims,
  worldPixelToTileIndex,
  fallbackUV,
  tileKey,
  TILE_SIZE,
} from './tile-manager.js';
export type {
  TileCoord,
  WorldRect,
  LevelGeom,
  EvictionEntry,
  FinerCoverage,
} from './tile-manager.js';
