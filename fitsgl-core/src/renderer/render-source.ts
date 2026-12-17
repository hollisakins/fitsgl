/**
 * Render-source model + the pure grid-compatibility guard (M4, decisions D7/D8).
 *
 * Split out of the GL-bound `FitsViewer` so the grid math unit-tests under Node
 * with no WebGL2 context (the project's split-pure-logic-from-GL rule): what a
 * viewer draws (one band, or three same-grid bands), how a source normalizes to
 * an ordered manager list, and whether a candidate band shares the viewer's
 * construction grid. The last check is `gridsMatch` (identical native shape +
 * WCS) AND `geomsEqual` (identical per-level tiling) — the latter catches a
 * same-shape pyramid built with a different fpack tile size, which `gridsMatch`
 * alone would accept and which would mis-tile the composite.
 *
 * Pure: no GL, no DOM. (`TilePyramid` here is a data handle — `getManifest()` —
 * not a GL object.)
 */

import type { TilePyramid } from '../fpack/tile-source.js';
import type { Manifest } from '../manifest.js';
import { gridsMatch, nestedGridOffset, type GridSpec } from '../wcs/grid-match.js';
import { buildLevelGeoms, TILE_SIZE, type LevelGeom } from './tile-manager.js';

/** Single-band render source: one pyramid, drawn grayscale or via a colormap. */
export interface SingleBandSource {
  kind: 'single';
  pyramid: TilePyramid;
}

/**
 * RGB composite render source: three single-band pyramids drawn as one color
 * image (R/G/B). Each band must share the viewer's reference grid or NEST in it
 * (`nestingOffset`): compositing samples all three from one shared tile texcoord
 * with no in-browser resampling (D7), except the narrow, exact nested case — a
 * band `2^k` coarser with aligned pixel corners, sampled through a per-channel
 * texel transform, i.e. NEAREST upsampling. Anything else is refused.
 */
export interface RgbSource {
  kind: 'rgb';
  r: TilePyramid;
  g: TilePyramid;
  b: TilePyramid;
}

/** One band participating in a weighted multi-band composite: a pyramid + weight. */
export interface WeightedBand {
  pyramid: TilePyramid;
  /** (R, G, B) contribution weight. */
  weight: readonly [number, number, number];
}

/**
 * Weighted multi-band composite (the faithful trilogy path): N single-band
 * pyramids, each contributing to R/G/B by its own weight. Like `RgbSource` every
 * band must share the reference grid or nest in it (`nestingOffset` — D7 and its
 * one narrow nested-scale exception). `RgbSource` is the special
 * case of 3 bands with unit per-channel weights; it is kept separate so the
 * strict-3 (linear/log/asinh) draw path stays byte-identical.
 */
export interface MultiBandSource {
  kind: 'multiband';
  bands: WeightedBand[];
}

/**
 * What a viewer draws: a single band, an RGB composite, or a weighted multi-band
 * composite. A bare `TilePyramid` is shorthand for `{ kind: 'single', pyramid }`
 * (the pre-M4 constructor signature stays valid).
 */
export type RenderSource = SingleBandSource | RgbSource | MultiBandSource;

export interface NormalizedSource {
  mode: 'single' | 'rgb' | 'multiband';
  /** length 1 for single-band; 3 (R, G, B) for RGB; N (ordered) for multiband. */
  pyramids: TilePyramid[];
  /** Per-band (R, G, B) weights, parallel to `pyramids`; present iff multiband. */
  weights?: Array<readonly [number, number, number]>;
}

export function isRenderSource(s: TilePyramid | RenderSource): s is RenderSource {
  const kind = (s as { kind?: unknown }).kind;
  return kind === 'single' || kind === 'rgb' || kind === 'multiband';
}

/** Normalize the constructor/`setSource` argument to a mode + ordered pyramids. */
export function normalizeSource(source: TilePyramid | RenderSource): NormalizedSource {
  if (isRenderSource(source)) {
    if (source.kind === 'rgb') return { mode: 'rgb', pyramids: [source.r, source.g, source.b] };
    if (source.kind === 'multiband') {
      return {
        mode: 'multiband',
        pyramids: source.bands.map((b) => b.pyramid),
        weights: source.bands.map((b) => b.weight),
      };
    }
    return { mode: 'single', pyramids: [source.pyramid] };
  }
  return { mode: 'single', pyramids: [source] };
}

/** A manifest's grid identity (z=0 WCS + native shape) for `gridsMatch`. */
export function manifestGridSpec(manifest: Manifest): GridSpec {
  const z0 = manifest.levels.find((l) => l.z === 0);
  return { wcs: z0 !== undefined ? z0.wcs : {}, shape: manifest.native_shape };
}

/** Deep-equal of two level-geometry maps (per-z shape + tile counts). */
export function geomsEqual(a: Map<number, LevelGeom>, b: Map<number, LevelGeom>): boolean {
  if (a.size !== b.size) return false;
  for (const [z, ga] of a) {
    const gb = b.get(z);
    if (gb === undefined) return false;
    if (ga.levelW !== gb.levelW || ga.levelH !== gb.levelH) return false;
    if (ga.nTilesX !== gb.nTilesX || ga.nTilesY !== gb.nTilesY) return false;
  }
  return true;
}

/**
 * Whether `manifest` shares the construction grid (`gridSpec` + `geoms`):
 * identical native shape + WCS (`gridsMatch`) AND identical per-level tiling
 * (`geomsEqual` — catches a same-shape pyramid built with a different fpack tile
 * size, which `gridsMatch` alone would accept). This is what lets every band
 * reuse the one set of grid-derived viewer state and one shared UV per tile.
 */
export function isCompatibleGrid(
  gridSpec: GridSpec,
  geoms: Map<number, LevelGeom>,
  manifest: Manifest,
): boolean {
  return (
    gridsMatch(gridSpec, manifestGridSpec(manifest)) && geomsEqual(geoms, buildLevelGeoms(manifest))
  );
}

/** Whether every level of `geoms` is tiled at the renderer's fixed `TILE_SIZE`. */
function tiledAt256(geoms: Map<number, LevelGeom>): boolean {
  for (const g of geoms.values()) {
    if (g.nTilesX !== Math.ceil(g.levelW / TILE_SIZE)) return false;
    if (g.nTilesY !== Math.ceil(g.levelH / TILE_SIZE)) return false;
  }
  return true;
}

/**
 * The level offset at which `band` draws on the `ref` grid, or `null` if it cannot
 * (the viewer's composite / `setSource` gate). `0` means the band shares the
 * reference grid: either exactly (`gridsMatch` + `geomsEqual`, the pre-existing
 * rule, so a same-grid dataset takes the unchanged path) or up to the one-pixel
 * far-edge tolerance. `k ≥ 1` means the band is a coarser NESTED grid
 * (`nestedGridOffset`): its level `j` covers exactly the sky of reference level
 * `j + k`, so the renderer upsamples it at draw time (NEAREST) instead of anyone
 * resampling it at build time. On top of the WCS check this requires every band
 * level that lands on a reference level to be within one pixel of that level's
 * shape (the trims of independent block-reduces), and both pyramids to be tiled
 * at `TILE_SIZE` — a pyramid built with another fpack tile size would mis-tile
 * (what `geomsEqual` used to catch for same-grid bands). Pure.
 */
export function nestingOffset(ref: Manifest, band: Manifest): number | null {
  const refGeoms = buildLevelGeoms(ref);
  const bandGeoms = buildLevelGeoms(band);
  const refSpec = manifestGridSpec(ref);
  const bandSpec = manifestGridSpec(band);
  if (gridsMatch(refSpec, bandSpec) && geomsEqual(refGeoms, bandGeoms)) return 0;
  const k = nestedGridOffset(refSpec, bandSpec);
  if (k === null) return null;
  if (!bandGeoms.has(0) || !tiledAt256(refGeoms) || !tiledAt256(bandGeoms)) return null;
  for (const [j, bg] of bandGeoms) {
    const rg = refGeoms.get(j + k);
    if (rg === undefined) continue; // beyond the reference's depth: never drawn
    if (Math.abs(bg.levelW - rg.levelW) > 1 || Math.abs(bg.levelH - rg.levelH) > 1) return null;
  }
  return k;
}

/**
 * The finest grid among `candidates` that every manifest in `bands` nests into
 * (`nestingOffset ≥ 0`), or `null` when there is none. This is the reference
 * grid a composite draws on: a coarse band is upsampled onto it, never the other
 * way round. Ties (equal offsets) keep the earliest candidate, so with
 * `candidates = bands` an all-same-grid composite keeps its first band, exactly
 * as before.
 */
export function finestNestingReference<T>(
  bands: readonly Manifest[],
  candidates: readonly T[],
  manifestOf: (c: T) => Manifest,
): T | null {
  let best: T | null = null;
  let bestDepth = -1;
  for (const c of candidates) {
    const m = manifestOf(c);
    let depth = 0;
    let ok = true;
    for (const b of bands) {
      const k = nestingOffset(m, b);
      if (k === null) {
        ok = false;
        break;
      }
      depth = Math.max(depth, k);
    }
    if (ok && depth > bestDepth) {
      best = c;
      bestDepth = depth;
    }
  }
  return best;
}
