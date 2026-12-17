/**
 * Tile selection math + GPU texture management.
 *
 * The selection logic is a set of pure functions (`targetLevel`,
 * `visibleTiles`, `coarserFallback`, `selectEvictions`, the geometry helpers) so
 * they can be unit-tested in Node without a GL context. The `TileManager` class
 * wires those together with the actual `WebGL2RenderingContext` and the
 * `TilePyramid`: it requests decoded `Float32Array` tiles, uploads them as R32F
 * textures, tracks last-visible frame for LRU eviction, and dedupes in-flight
 * requests.
 *
 * Level/zoom convention (matches the Phase 1 pyramid and the manifest): z=0 is
 * native resolution; each step up in z halves resolution. A tile (z, tx, ty)
 * covers `256 * 2^z` world (native) pixels per side starting at
 * `(tx, ty) * 256 * 2^z`, except high-index edge tiles, which are smaller when
 * the level's pixel dimensions are not a multiple of 256.
 */

import type { Manifest } from '../manifest.js';
import { isAbortError, type TilePyramid } from '../fpack/tile-source.js';
import type { WorldBounds } from './camera.js';
import { createTileTexture } from './gl-util.js';
import { noteDiagEvent, registerDiagGauge } from '../diagnostics.js';

/** fpack-internal tile edge, in level pixels (every pyramid level uses 256). */
export const TILE_SIZE = 256;

export interface TileCoord {
  level: number;
  tileX: number;
  tileY: number;
}

export interface WorldRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Per-level geometry needed for tile<->world math. */
export interface LevelGeom {
  z: number;
  /** Level image dimensions in level pixels. */
  levelW: number;
  levelH: number;
  /** Tile counts along each axis. */
  nTilesX: number;
  nTilesY: number;
}

/** Stable cache key for a tile, matching the engine's `level/x/y` form. */
export function tileKey(level: number, tileX: number, tileY: number): string {
  return `${level}/${tileX}/${tileY}`;
}

/** Build a z -> LevelGeom map from the manifest's per-level shape/tile counts. */
export function buildLevelGeoms(manifest: Manifest): Map<number, LevelGeom> {
  const map = new Map<number, LevelGeom>();
  for (const lvl of manifest.levels) {
    const [levelH, levelW] = lvl.shape;
    const [nTilesY, nTilesX] = lvl.fpack_tile_count;
    map.set(lvl.z, { z: lvl.z, levelW, levelH, nTilesX, nTilesY });
  }
  return map;
}

/**
 * Pixel dimensions of a single tile, accounting for partial high-index edge
 * tiles (astropy stores those at their true smaller size).
 */
export function tilePixelDims(
  geom: LevelGeom,
  tileX: number,
  tileY: number,
): { width: number; height: number } {
  return {
    width: Math.min(TILE_SIZE, geom.levelW - tileX * TILE_SIZE),
    height: Math.min(TILE_SIZE, geom.levelH - tileY * TILE_SIZE),
  };
}

/**
 * Map a world (native-pixel) point to the tile + in-tile location that holds it at
 * level `geom.z`, or `null` when the point is outside the level grid. A level pixel
 * `lx` covers the world span `[lx·f, (lx+1)·f)` with `f = 2^z` (the inverse of
 * `tileWorldRect`), so `lx = floor(worldX / f)`. `index` is the offset into the
 * tile's decoded row-major `Float32Array`, whose row stride is `width` — taken from
 * `tilePixelDims` so partial high-index edge tiles index correctly. Pure (GL/DOM-free):
 * the cursor value readout uses it; unit-tested under Node.
 */
export function worldPixelToTileIndex(
  geom: LevelGeom,
  worldX: number,
  worldY: number,
): { tileX: number; tileY: number; col: number; row: number; index: number } | null {
  const f = 2 ** geom.z;
  const lx = Math.floor(worldX / f);
  const ly = Math.floor(worldY / f);
  if (lx < 0 || ly < 0 || lx >= geom.levelW || ly >= geom.levelH) return null;
  const tileX = Math.floor(lx / TILE_SIZE);
  const tileY = Math.floor(ly / TILE_SIZE);
  const col = lx - tileX * TILE_SIZE;
  const row = ly - tileY * TILE_SIZE;
  const { width } = tilePixelDims(geom, tileX, tileY);
  return { tileX, tileY, col, row, index: row * width + col };
}

/** World-space rectangle covered by a tile (native pixels). */
export function tileWorldRect(
  geom: LevelGeom,
  tileX: number,
  tileY: number,
): WorldRect {
  const f = 2 ** geom.z;
  const px1 = Math.min((tileX + 1) * TILE_SIZE, geom.levelW);
  const py1 = Math.min((tileY + 1) * TILE_SIZE, geom.levelH);
  return {
    x0: tileX * TILE_SIZE * f,
    y0: tileY * TILE_SIZE * f,
    x1: px1 * f,
    y1: py1 * f,
  };
}

/**
 * Pick the pyramid level whose one tile-pixel maps to about one screen pixel:
 * `2^z ≈ 1 / zoom`. Rounded to the nearest level and clamped to [0, maxLevel].
 */
export function targetLevel(zoom: number, maxLevel: number): number {
  if (!(zoom > 0)) return maxLevel;
  const z = Math.round(-Math.log2(zoom));
  return Math.max(0, Math.min(maxLevel, z));
}

/**
 * Choose the pyramid level to DISPLAY this frame, deferring level switches until
 * interaction settles (the behaviour CARTA gets from debouncing tile requests).
 *
 * Block-averaged coarser levels genuinely carry less noise (σ drops by 2× per
 * level), so switching levels live mid-gesture makes the displayed noise visibly
 * melt down as the user zooms — jarring. Instead, during an active gesture
 * (`idle` false) we keep the previously-settled `held` level: the camera
 * transform just resamples the resident textures (NEAREST), so the noise level
 * stays put — decimated on zoom-out, blocky on zoom-in — until motion stops. On
 * settle (`idle` true), with deferral off, or before any level has been held, the
 * freshly-computed `live` level is adopted (and becomes the new held level), so
 * the correct resolution loads and crossfades in once.
 *
 * The held level is clamped to `[0, maxLevel]` so a value that outlived a change
 * in pyramid depth can never select a missing geom.
 */
export function resolveDisplayLevel(
  live: number,
  held: number | null,
  idle: boolean,
  defer: boolean,
  maxLevel: number,
): { level: number; held: number } {
  if (defer && !idle && held !== null) {
    const clamped = Math.max(0, Math.min(held, maxLevel));
    return { level: clamped, held: clamped };
  }
  return { level: live, held: live };
}

/**
 * Tiles at `level` whose world rectangles intersect the viewport bounds.
 * Returns an empty array if the viewport does not overlap the level's imaged
 * area at all. Tiles are returned in row-major order (y outer, x inner).
 */
export function visibleTiles(geom: LevelGeom, bounds: WorldBounds): TileCoord[] {
  const f = 2 ** geom.z;
  const span = TILE_SIZE * f; // world pixels per full tile
  const worldW = geom.levelW * f;
  const worldH = geom.levelH * f;

  // Intersect the (possibly inverted/negative) viewport with the imaged area.
  const minX = Math.max(0, Math.min(bounds.x0, bounds.x1));
  const maxX = Math.min(worldW, Math.max(bounds.x0, bounds.x1));
  const minY = Math.max(0, Math.min(bounds.y0, bounds.y1));
  const maxY = Math.min(worldH, Math.max(bounds.y0, bounds.y1));
  if (maxX <= minX || maxY <= minY) return [];

  const tx0 = Math.max(0, Math.floor(minX / span));
  // maxX is an exclusive edge; nudge inward so a viewport ending exactly on a
  // tile boundary does not pull in the next (empty) tile column.
  const tx1 = Math.min(geom.nTilesX - 1, Math.floor((maxX - 1e-6) / span));
  const ty0 = Math.max(0, Math.floor(minY / span));
  const ty1 = Math.min(geom.nTilesY - 1, Math.floor((maxY - 1e-6) / span));

  const tiles: TileCoord[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      tiles.push({ level: geom.z, tileX: tx, tileY: ty });
    }
  }
  return tiles;
}

/**
 * Tiles in a `margin`-tile band just outside the viewport (the visible tiles are
 * excluded) — the prefetch ring, so a pan reveals already-loading tiles instead
 * of a cold edge. Same intersection + edge-nudge math as `visibleTiles`, then the
 * tile box is grown by `margin` on each side and the visible box subtracted.
 * When space is tight, keep a stable subset nearest the viewport centre.
 * Choosing by geometry keeps every band and every idle frame in agreement.
 */
export function ringTiles(
  geom: LevelGeom,
  bounds: WorldBounds,
  margin: number,
  limit = Infinity,
): TileCoord[] {
  if (margin <= 0 || limit <= 0) return [];
  const f = 2 ** geom.z;
  const span = TILE_SIZE * f;
  const worldW = geom.levelW * f;
  const worldH = geom.levelH * f;

  const minX = Math.max(0, Math.min(bounds.x0, bounds.x1));
  const maxX = Math.min(worldW, Math.max(bounds.x0, bounds.x1));
  const minY = Math.max(0, Math.min(bounds.y0, bounds.y1));
  const maxY = Math.min(worldH, Math.max(bounds.y0, bounds.y1));
  if (maxX <= minX || maxY <= minY) return [];

  const vtx0 = Math.max(0, Math.floor(minX / span));
  const vtx1 = Math.min(geom.nTilesX - 1, Math.floor((maxX - 1e-6) / span));
  const vty0 = Math.max(0, Math.floor(minY / span));
  const vty1 = Math.min(geom.nTilesY - 1, Math.floor((maxY - 1e-6) / span));

  const tx0 = Math.max(0, vtx0 - margin);
  const tx1 = Math.min(geom.nTilesX - 1, vtx1 + margin);
  const ty0 = Math.max(0, vty0 - margin);
  const ty1 = Math.min(geom.nTilesY - 1, vty1 + margin);

  const tiles: TileCoord[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      if (tx >= vtx0 && tx <= vtx1 && ty >= vty0 && ty <= vty1) continue; // visible: skip
      tiles.push({ level: geom.z, tileX: tx, tileY: ty });
    }
  }
  if (tiles.length <= limit) return tiles;
  const cx = (bounds.x0 + bounds.x1) / 2;
  const cy = (bounds.y0 + bounds.y1) / 2;
  return centerOutOrder(tiles, geom, cx, cy).slice(0, limit);
}

/**
 * Every tile of a level, row-major (y outer, x inner). Used to pin the fit-level
 * "floor" grid — the coarsest level the viewer ever displays — so the zoom-out
 * fallback never drops below fit-to-window resolution (and a cold open paints at
 * fit resolution directly instead of the 1-tile whole-image blur). It enumerates
 * EVERY tile of the level across the whole mosaic — but the caller picks the floor
 * LEVEL to roughly match the fit-to-window resolution, so the level's pixel
 * dimensions (and hence its full tile count) are on the order of the viewport, not
 * the mosaic's native size; the count scales with the window/DPR via that choice.
 */
export function allLevelTiles(geom: LevelGeom): TileCoord[] {
  const tiles: TileCoord[] = [];
  for (let ty = 0; ty < geom.nTilesY; ty++) {
    for (let tx = 0; tx < geom.nTilesX; tx++) {
      tiles.push({ level: geom.z, tileX: tx, tileY: ty });
    }
  }
  return tiles;
}

/**
 * Reorder visible tiles center-out: nearest to the world point `(cx, cy)` first,
 * so the area the user is looking at sharpens before the periphery (CARTA orders
 * every request batch by squared distance to its view focus point). Pure; returns
 * a new array sorted by the squared distance from each tile's world-rect centre to
 * `(cx, cy)`. A stable, allocation-light comparator — the per-tile distance is
 * recomputed in the comparator, which is fine for the handful of visible tiles.
 */
export function centerOutOrder(
  tiles: readonly TileCoord[],
  geom: LevelGeom,
  cx: number,
  cy: number,
): TileCoord[] {
  const dist2 = (t: TileCoord): number => {
    const r = tileWorldRect(geom, t.tileX, t.tileY);
    const mx = (r.x0 + r.x1) / 2 - cx;
    const my = (r.y0 + r.y1) / 2 - cy;
    return mx * mx + my * my;
  };
  return [...tiles].sort((a, b) => dist2(a) - dist2(b));
}

/**
 * Find the finest loaded coarser ancestor of a tile for progressive-refinement
 * fallback while the target tile is still loading. Walks up one level at a time
 * (each level halves the tile index) and returns the first ancestor for which
 * `isLoaded` is true, or null if none up to `maxLevel` is available.
 */
export function coarserFallback(
  level: number,
  tileX: number,
  tileY: number,
  maxLevel: number,
  isLoaded: (level: number, tileX: number, tileY: number) => boolean,
): TileCoord | null {
  for (let cl = level + 1; cl <= maxLevel; cl++) {
    const k = cl - level;
    const ctx = Math.floor(tileX / 2 ** k);
    const cty = Math.floor(tileY / 2 ** k);
    if (isLoaded(cl, ctx, cty)) return { level: cl, tileX: ctx, tileY: cty };
  }
  return null;
}

/**
 * Finest pyramid level `cl >= level` at which the tile (or its shared ancestor)
 * is resident in EVERY composite band — for RGB compositing (decision D7).
 *
 * The tile vertex shader exposes a single `u_uv`/`v_uv`, so all three channels
 * must be sampled from the same source level + sub-rectangle in one draw call;
 * registration is guaranteed only when the three bands draw from a COMMON level.
 * Unlike `coarserFallback` (which starts at `level + 1` because the single-band
 * path checks the target level itself separately), this INCLUDES `cl = level` by
 * default — the common, fully-loaded steady state — then walks up one level at a
 * time (each step halves the tile index). Pass `fromLevel = level + 1` to start
 * strictly coarser (used when the target level is already handled, e.g. as a
 * crossfade base that must differ from the target). `hasAll(level, tileX, tileY)`
 * must report whether the composite is drawable from that tile — classically
 * "every band resident"; with per-band coverage gaps, "every band resident or
 * permanently absent, at least one resident" (`compositeResidency`). Returns the
 * common level and its ancestor tile index, or null if no level up to `maxLevel`
 * satisfies it.
 */
export function commonResidentLevel(
  level: number,
  tileX: number,
  tileY: number,
  maxLevel: number,
  hasAll: (level: number, tileX: number, tileY: number) => boolean,
  fromLevel: number = level,
): TileCoord | null {
  for (let cl = fromLevel; cl <= maxLevel; cl++) {
    const k = cl - level;
    const ctx = Math.floor(tileX / 2 ** k);
    const cty = Math.floor(tileY / 2 ** k);
    if (hasAll(cl, ctx, cty)) return { level: cl, tileX: ctx, tileY: cty };
  }
  return null;
}

/**
 * One band's relationship to a composite tile:
 *  - `'resident'` — the band has the tile decoded + GPU-resident.
 *  - `'absent'`   — the band's pyramid ships NO supertile covering the tile (a
 *    coverage gap: the builder drops all-NaN supertiles, so a band paving only
 *    part of a shared grid simply has none there). The tile will NEVER load.
 *  - `'loading'`  — neither: requested (or requestable) but not resident yet.
 */
export type BandTileState = 'resident' | 'absent' | 'loading';

/**
 * Classify a composite tile from its per-band states (pure; the compositing
 * counterpart of D8's per-pixel NaN rule, lifted to tile residency):
 *
 *  - `'pending'` — some band is still loading: hold (draw a fallback), exactly
 *    as before.
 *  - `'ready'`   — every band is resident or permanently absent, and at least
 *    one is resident: drawable NOW. An absent band can never load, so waiting on
 *    it would pin the whole composite at the coarsest level where every band
 *    happens to have coverage (the "blocky low-res over partial filter
 *    coverage" bug); instead the caller binds an all-NaN stand-in texture for
 *    each absent band and the shader's NaN→zero-contribution rule (D8) does the
 *    rest.
 *  - `'empty'`   — every band is permanently absent: genuine no-data, nothing
 *    to draw (the background shows through, matching what the shader would emit).
 */
export function compositeResidency(
  states: readonly BandTileState[],
): 'ready' | 'pending' | 'empty' {
  let resident = 0;
  for (const s of states) {
    if (s === 'loading') return 'pending';
    if (s === 'resident') resident++;
  }
  return resident > 0 ? 'ready' : 'empty';
}

/** A finer level plus the descendant tiles of a target that are resident there. */
export interface FinerCoverage {
  level: number;
  /** Resident descendant tiles at `level` — a SUBSET of the 2ᵏ×2ᵏ block (partial). */
  tiles: TileCoord[];
}

/**
 * Default depth cap for `finerFallback`: how many levels below the target the
 * walk may probe. Each step down quadruples the descendant probes (4ᵏ at depth
 * k), so an uncapped walk costs O(4^level) `isLoaded` calls per missing tile —
 * and the viewer runs it every frame for every missing/fading tile, which at
 * coarse levels over a cold region is tens of thousands of map lookups per
 * frame. Depth 2 bounds it at 4 + 16 = 20 probes per tile. Detail more than two
 * levels finer is NEAREST-decimated ≥4× on screen anyway (visually ~the coarse
 * base), and the pinned floor keeps the frame hole-free regardless.
 */
export const FINER_FALLBACK_MAX_DEPTH = 2;

/**
 * Finer-level fallback (the zoom-OUT counterpart of `coarserFallback`). When a
 * target tile is not yet resident, the FINER level the user just left is often
 * still GPU-resident and covers the same world area at higher resolution — far
 * better than upscaling a coarse ancestor. Walks DOWN from `level - 1` toward
 * `level - maxDepth` (clamped at 0; see `FINER_FALLBACK_MAX_DEPTH` for why the
 * walk is capped) and returns the NEAREST finer level that has ANY resident
 * descendant of the target, together with the subset of its 2ᵏ×2ᵏ descendant
 * block that is resident.
 *
 * Coverage is deliberately PARTIAL: the caller draws a coarse ancestor as a base
 * first (always hole-free, thanks to the pinned coarsest tile) and then overlays
 * these finer tiles on top, so the screen shows sharp detail wherever the finer
 * level loaded and falls back to coarse only in the real gaps. Requiring *full*
 * coverage instead is brittle — at the viewport periphery and during fast or
 * multi-level zoom-outs the finer block is rarely complete, which would drop the
 * whole tile to a coarse upscale (the "big blocks" flash) AND leave the finer
 * tiles un-acquired, so they evict out from under the next frame. The caller must
 * `acquire` the returned tiles (mark them visible) to keep the level resident.
 * Reuses no fetches: it only consults what is already resident.
 */
export function finerFallback(
  level: number,
  tileX: number,
  tileY: number,
  isLoaded: (level: number, tileX: number, tileY: number) => boolean,
  maxDepth: number = FINER_FALLBACK_MAX_DEPTH,
): FinerCoverage | null {
  const floor = Math.max(0, level - maxDepth);
  for (let fl = level - 1; fl >= floor; fl--) {
    const n = 2 ** (level - fl);
    const bx = tileX * n;
    const by = tileY * n;
    const tiles: TileCoord[] = [];
    for (let dy = 0; dy < n; dy++) {
      for (let dx = 0; dx < n; dx++) {
        const x = bx + dx;
        const y = by + dy;
        if (isLoaded(fl, x, y)) tiles.push({ level: fl, tileX: x, tileY: y });
      }
    }
    if (tiles.length > 0) return { level: fl, tiles };
  }
  return null;
}

/**
 * UV sub-rectangle of an ancestor tile's texture that corresponds to a
 * (smaller) descendant tile's world rectangle. Used to draw a coarse tile into
 * a fine tile's screen area. (0,0) = top-left of the texture, matching the
 * non-flipped upload in `createTileTexture`.
 */
export function fallbackUV(target: WorldRect, ancestor: WorldRect): [number, number, number, number] {
  const aw = ancestor.x1 - ancestor.x0;
  const ah = ancestor.y1 - ancestor.y0;
  // The pyramid is built by independent per-level block-reduce with remainder
  // trimming, so a fine level's imaged area can extend a few native pixels past a
  // coarser ancestor's at the high edge — making (target.x1 - ancestor.x0)/aw
  // slightly exceed 1. Clamp so the sub-rect stays inside the ancestor texture.
  const clamp01 = (t: number): number => Math.min(1, Math.max(0, t));
  return [
    clamp01((target.x0 - ancestor.x0) / aw),
    clamp01((target.y0 - ancestor.y0) / ah),
    clamp01((target.x1 - ancestor.x0) / aw),
    clamp01((target.y1 - ancestor.y0) / ah),
  ];
}

/**
 * A reference-grid tile's counterpart in a band whose grid nests `offset` levels
 * coarser (`nestingOffset`): band level `j` covers exactly the sky of reference
 * level `j + offset` with the SAME tile indices (both grids tile at 256 px and a
 * band pixel at level `j` is a reference pixel at level `j + offset`). Reference
 * levels finer than the band's native resolution (`level < offset`) all fall in
 * the band's level-0 tile that contains them (`index >> (offset - level)`), drawn
 * as a sub-rectangle — the per-channel form of `coarserFallback`'s maths.
 * `offset = 0` is the identity. Pure.
 */
export function bandTileFor(level: number, tileX: number, tileY: number, offset: number): TileCoord {
  if (level >= offset) return { level: level - offset, tileX, tileY };
  const d = 2 ** (offset - level);
  return { level: 0, tileX: Math.floor(tileX / d), tileY: Math.floor(tileY / d) };
}

/**
 * A band's level geometry re-expressed on the reference world grid: band level
 * `j` becomes a `LevelGeom` with `z = j + offset`, so `tileWorldRect` /
 * `worldPixelToTileIndex` give the band tile's footprint and pixel lookup in
 * reference world pixels. Keyed by the BAND's own level. Pure.
 */
export function bandWorldGeoms(bandGeoms: Map<number, LevelGeom>, offset: number): Map<number, LevelGeom> {
  const out = new Map<number, LevelGeom>();
  for (const [j, g] of bandGeoms) out.set(j, { ...g, z: j + offset });
  return out;
}

/**
 * Deepest reference level at which every band still has a pyramid level:
 * `min(refMax, bandMax_i + offset_i)`. The coarsest reference level can lack a
 * counterpart in a coarser band (its own depth comes from its own size, and the
 * one-pixel edge tolerance can cost it one level), and a missing level would read
 * as a permanently absent band — drawn as NaN, not upsampled. Capping the levels
 * the viewer selects here guarantees every drawn level exists in every band. Pure.
 */
export function compositeMaxLevel(
  refMaxLevel: number,
  bands: ReadonlyArray<{ maxLevel: number; offset: number }>,
): number {
  let m = refMaxLevel;
  for (const b of bands) m = Math.min(m, b.maxLevel + b.offset);
  return Math.max(0, m);
}

/**
 * A band texture's footprint on the reference grid: its world rect (reference
 * world pixels) and the world size of one of its texels (`2^z` of its world level
 * — a power of two, so every quantity derived from it is exact in float32).
 */
export interface TextureFrame {
  rect: WorldRect;
  texel: number;
}

/**
 * Per-channel texture transform for a band drawn on the reference grid, in the
 * band's own TEXEL units. The tile quad's shared texcoord `v_uv` spans `src` (the
 * reference tile rect the draw's `u_uv` is defined over); the band's texture is
 * `tex`. Returns `[ex, ey, ox, oy]`: `src` spans `e` texels starting at texel `o`,
 * so the shader picks texel `floor(v_uv · e) + o` — NEAREST done by hand, in exact
 * arithmetic (`e` is a world extent over a power of two, `o` an integer because
 * tiles align). That makes a nested coarse band resolve even exact texel-boundary
 * ties the way a build-time upsampled band does: `floor(v_uv·11)` and
 * `floor(v_uv·22)` differ only by a power-of-two scale. `e` may be fractional (a
 * reference tile trimmed to an odd fine-pixel width ends mid coarse pixel), and
 * `o + e` may run past the texture (a coarse band one pixel short at the far
 * edge) — the shader treats that strip as no data, never edge-clamped.
 *
 * When the texture covers `src` exactly (a same-grid band, always) this returns
 * `IDENTITY_TEX_TRANSFORM` and the shader samples `texture(tex, v_uv)` exactly as
 * before nesting existed, so same-grid rendering is bit-identical. Pure.
 */
export function bandTexTransform(src: WorldRect, tex: TextureFrame): [number, number, number, number] {
  const r = tex.rect;
  if (src.x0 === r.x0 && src.y0 === r.y0 && src.x1 === r.x1 && src.y1 === r.y1) {
    return [...IDENTITY_TEX_TRANSFORM];
  }
  const t = tex.texel;
  return [(src.x1 - src.x0) / t, (src.y1 - src.y0) / t, (src.x0 - r.x0) / t, (src.y0 - r.y0) / t];
}

/**
 * The identity per-channel transform (same-grid band, or the NaN stand-in): a
 * zero extent is the shader's sentinel for "sample `v_uv` directly".
 */
export const IDENTITY_TEX_TRANSFORM: readonly [number, number, number, number] = [0, 0, 0, 0];

export interface EvictionEntry {
  key: string;
  lastVisibleFrame: number;
}

/**
 * Pure eviction policy. A tile is dropped if it has not been visible for more
 * than `maxIdle` frames; on top of that, if more than `budget` tiles remain,
 * the least-recently-visible survivors are dropped until the budget is met.
 * Tiles visible on the *current* frame are never budget-evicted — otherwise a
 * viewport needing more than `budget` tiles would drop tiles it just drew and
 * re-upload them next frame (thrash/flicker); the budget is allowed to be
 * temporarily exceeded instead. Returns the keys to evict.
 */
export function selectEvictions(
  entries: EvictionEntry[],
  budget: number,
  frame: number,
  maxIdle: number,
): string[] {
  const evict = new Set<string>();
  for (const e of entries) {
    if (frame - e.lastVisibleFrame > maxIdle) evict.add(e.key);
  }
  let count = entries.length - evict.size; // resident after idle eviction
  if (count <= budget) return [...evict];
  const candidates = entries
    .filter((e) => !evict.has(e.key) && e.lastVisibleFrame !== frame)
    .sort((a, b) => a.lastVisibleFrame - b.lastVisibleFrame); // oldest first
  for (let i = 0; count > budget && i < candidates.length; i++) {
    evict.add(candidates[i].key);
    count--;
  }
  return [...evict];
}

interface TileTexture {
  texture: WebGLTexture;
  width: number;
  height: number;
  lastVisibleFrame: number;
  /** Wall-clock ms when the tile was uploaded — drives the crossfade-in ramp. */
  uploadedAt: number;
}

/**
 * Owns the GPU-side tile textures: requests decoded tiles from the pyramid,
 * uploads them, tracks visibility for eviction, and dedupes concurrent
 * requests. The selection math above does the deciding; this class does the IO
 * and GL side effects.
 *
 * Every public method takes REFERENCE-grid coordinates (the viewer's one tile
 * grid). A band whose grid nests `levelOffset` levels coarser (`nestingOffset`)
 * translates them to its own `(level, tileX, tileY)` with `bandTileFor`, so the
 * viewer drives every band with the same tile selection; textures, in-flight
 * requests and coverage are keyed by the BAND's own tiles (one coarse tile backs
 * up to 4^k reference tiles and is fetched + uploaded once). `geoms` are the
 * band's OWN level geometries. With `levelOffset = 0` the mapping is the identity.
 */
export class TileManager {
  private readonly textures = new Map<string, TileTexture>();
  private readonly inflight = new Set<string>();
  /**
   * Per-level tile-coverage bitmaps (one bit per tile of the level's FULL grid;
   * set = some supertile covers the tile), built once per consulted level from
   * the manifest's supertile rectangles; see `absent()`. Memory is bounded by
   * the pyramid's own grid size (bits), independent of how many tiles a
   * long-lived viewer ever visits — a per-consulted-tile memo would grow
   * without bound across a session of panning a large mosaic.
   */
  private readonly coverage = new Map<number, Uint8Array>();
  /** Tile keys whose level file+index has been speculatively warmed (`warmLevel`),
   *  so the warm fires once per supertile rather than every idle frame. */
  private readonly warmed = new Set<string>();
  /**
   * In-flight FETCH-phase requests (not yet decoded): their abort controller +
   * level, so `cancelExcept` can abort tiles that scrolled out of the retention
   * region before loading. A tile leaves this map once decoded (it moves to
   * `pendingUploads`). An aborted fetch still owns its key until it settles.
   */
  private readonly fetches = new Map<string, { controller: AbortController; level: number; redraw: boolean }>();
  /**
   * Decoded tiles awaiting GPU upload. The upload (texImage2D) is deferred out of
   * the fetch/decode callback into `flushUploads`, which the viewer calls with a
   * per-frame budget — so a burst of tiles decoded in parallel (or served fast
   * from the disk cache on a warm reload) can't stall the frame with many uploads
   * at once. A queued tile stays in `inflight` so it is not re-requested.
   */
  private readonly pendingUploads: Array<{
    level: number;
    key: string;
    data: Float32Array;
    width: number;
    height: number;
  }> = [];
  /** Current render frame, set by the viewer at the start of each draw. */
  frame = 0;
  private destroyed = false;
  /**
   * Per-band GPU texture budget (max resident tiles before LRU eviction kicks in).
   * Mutable because the viewer raises it to cover the pinned fit-level floor grid,
   * whose size tracks the window — so the working-set headroom stays constant as
   * the floor grows on a larger display.
   */
  budget: number;
  private readonly unregisterGauge: () => void;
  /** The band's levels on the reference world grid (`bandWorldGeoms`). */
  private readonly worldGeoms: Map<number, LevelGeom>;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly pyramid: TilePyramid,
    private readonly geoms: Map<number, LevelGeom>,
    budget: number,
    private readonly onTileLoaded: () => void,
    /** Levels by which this band's grid is coarser than the reference (≥ 0). */
    readonly levelOffset: number = 0,
  ) {
    this.budget = budget;
    this.worldGeoms = bandWorldGeoms(geoms, levelOffset);
    this.unregisterGauge = registerDiagGauge('tile-manager', () => {
      let aborted = 0;
      for (const f of this.fetches.values()) if (f.controller.signal.aborted) aborted++;
      return {
        textures: this.textures.size,
        budget: this.budget,
        // Keys owned by a request: fetching, awaiting upload, or aborted-unsettled.
        inflight: this.inflight.size,
        fetching: this.fetches.size,
        // Aborted fetches that have not settled still own their key (no re-request).
        abortedUnsettled: aborted,
        pendingUploads: this.pendingUploads.length,
        frame: this.frame,
      };
    });
  }

  /** The band's own level for a reference level (`bandTileFor`). */
  private bandLevel(level: number): number {
    return level >= this.levelOffset ? level - this.levelOffset : 0;
  }

  /** The band's own tile index for a reference tile index at `level`. */
  private bandIndex(level: number, i: number): number {
    return level >= this.levelOffset ? i : Math.floor(i / 2 ** (this.levelOffset - level));
  }

  /** The band-tile cache key backing a reference tile. */
  keyFor(level: number, tileX: number, tileY: number): string {
    return tileKey(this.bandLevel(level), this.bandIndex(level, tileX), this.bandIndex(level, tileY));
  }

  /** The band's own tile backing a reference tile (`bandTileFor`). */
  bandTile(level: number, tileX: number, tileY: number): TileCoord {
    return bandTileFor(level, tileX, tileY, this.levelOffset);
  }

  /**
   * Footprint on the reference grid of the band TEXTURE that backs a reference
   * tile — the `tex` argument of `bandTexTransform`. Null when the band has no
   * such level (never drawn: see `compositeMaxLevel`).
   */
  textureFrame(level: number, tileX: number, tileY: number): TextureFrame | null {
    const bl = this.bandLevel(level);
    const g = this.worldGeoms.get(bl);
    if (g === undefined) return null;
    return {
      rect: tileWorldRect(g, this.bandIndex(level, tileX), this.bandIndex(level, tileY)),
      texel: 2 ** g.z,
    };
  }

  /** The band's level geometry on the reference world grid, keyed by band level. */
  worldGeom(bandLevel: number): LevelGeom | undefined {
    return this.worldGeoms.get(bandLevel);
  }

  /** Deepest level of the band's own pyramid. */
  get maxBandLevel(): number {
    let m = 0;
    for (const z of this.geoms.keys()) m = Math.max(m, z);
    return m;
  }

  /** Whether a request for the tile is outstanding (fetching or awaiting upload). */
  isInflight(level: number, tileX: number, tileY: number): boolean {
    return this.inflight.has(this.keyFor(level, tileX, tileY));
  }

  has(level: number, tileX: number, tileY: number): boolean {
    return this.textures.has(this.keyFor(level, tileX, tileY));
  }

  /**
   * Whether the tile is PERMANENTLY absent for this band: the level is not in
   * the manifest, the tile is outside the level grid, or no supertile of the
   * band's pyramid covers (tileX, tileY) — a coverage gap in a band that only
   * partly paves its shared grid (the builder drops all-NaN supertiles), or the
   * far-edge strip a nested coarse band is one pixel short of. Coordinates are
   * the reference grid's, mapped to the band's own tile first.
   * Distinct from "not yet resident" (`has`): an absent tile will never load —
   * `request` skips it — so composite draw paths treat it as an all-NaN
   * stand-in instead of waiting for it forever (`compositeResidency`). O(1) per
   * probe (it runs every frame for every consulted tile) against a per-level
   * coverage bitmap built once from the manifest — the manifest is immutable,
   * and the bitmap's size is fixed by the level grid, not by how many tiles
   * were ever probed.
   */
  absent(level: number, tileX: number, tileY: number): boolean {
    const bl = this.bandLevel(level);
    const bx = this.bandIndex(level, tileX);
    const by = this.bandIndex(level, tileY);
    const geom = this.geoms.get(bl);
    if (geom === undefined) return true;
    // Out-of-grid probes are absent by definition — and must not index the
    // bitmap, where (tileY * nTilesX + tileX) would alias another tile's bit.
    if (bx < 0 || by < 0 || bx >= geom.nTilesX || by >= geom.nTilesY) return true;
    const bits = this.coverageBitmap(bl, geom);
    const idx = by * geom.nTilesX + bx;
    return ((bits[idx >> 3] ?? 0) & (1 << (idx & 7))) === 0;
  }

  /** The level's coverage bitmap, built on first consult by rasterizing the
   *  manifest's (disjoint) supertile rectangles — O(covered tiles), once. */
  private coverageBitmap(level: number, geom: LevelGeom): Uint8Array {
    let bits = this.coverage.get(level);
    if (bits === undefined) {
      bits = new Uint8Array(Math.ceil((geom.nTilesX * geom.nTilesY) / 8));
      const lvl = this.pyramid.getManifest().levels.find((l) => l.z === level);
      if (lvl !== undefined) {
        for (const st of lvl.supertiles) {
          const x0 = Math.max(0, st.tile_origin[0]);
          const y0 = Math.max(0, st.tile_origin[1]);
          const x1 = Math.min(geom.nTilesX, st.tile_origin[0] + st.tile_count[0]);
          const y1 = Math.min(geom.nTilesY, st.tile_origin[1] + st.tile_count[1]);
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const i = y * geom.nTilesX + x;
              bits[i >> 3]! |= 1 << (i & 7);
            }
          }
        }
      }
      this.coverage.set(level, bits);
    }
    return bits;
  }

  /** Texture for a tile, marking it visible this frame, or undefined if absent. */
  acquire(level: number, tileX: number, tileY: number): TileTexture | undefined {
    const entry = this.textures.get(this.keyFor(level, tileX, tileY));
    if (entry !== undefined) entry.lastVisibleFrame = this.frame;
    return entry;
  }

  /**
   * Speculatively warm a level's file + tile index (no tile fetch/decode), so a
   * later `request` at that level pays only the tile-bytes round trip instead of
   * the file-open + index-parse round trips on top — used to hide the per-level
   * first-touch cliff for an anticipated zoom-in. Deduped per tile key so it fires
   * once per supertile; on failure the key is cleared so a later idle frame can
   * retry. One warmed tile covers the whole level index for its supertile.
   */
  warmLevel(refLevel: number, refX: number, refY: number): void {
    const level = this.bandLevel(refLevel);
    const tileX = this.bandIndex(refLevel, refX);
    const tileY = this.bandIndex(refLevel, refY);
    const key = tileKey(level, tileX, tileY);
    if (this.warmed.has(key) || this.textures.has(key) || this.inflight.has(key)) return;
    // No supertile covers this tile (a gap in a partly-covered shared grid): nothing
    // to warm, and prefetching would just fail.
    if (!this.pyramid.hasTile(level, tileX, tileY)) return;
    this.warmed.add(key);
    this.pyramid.prefetchTileIndex(level, tileX, tileY).catch(() => {
      this.warmed.delete(key);
    });
  }

  /** Kick off loading a tile if not already resident or in flight. */
  request(refLevel: number, refX: number, refY: number): void {
    const level = this.bandLevel(refLevel);
    const tileX = this.bandIndex(refLevel, refX);
    const tileY = this.bandIndex(refLevel, refY);
    const key = tileKey(level, tileX, tileY);
    if (this.destroyed || this.textures.has(key)) return;
    if (this.inflight.has(key)) {
      // Pan back before abort settles: the pyramid still dedupes against the
      // doomed promise. Schedule a fresh selection once it releases the key.
      const pending = this.fetches.get(key);
      if (pending?.controller.signal.aborted) pending.redraw = true;
      return;
    }
    const geom = this.geoms.get(level);
    if (geom === undefined) return;
    // No supertile covers this tile — a gap in a band that only partly covers its
    // shared grid (or a survey's irregular edge). Treat it as permanently absent:
    // skip the fetch so the caller's coarser/RGB fallback handles the hole, instead
    // of re-issuing a doomed request (and logging) every frame.
    if (!this.pyramid.hasTile(level, tileX, tileY)) return;
    this.inflight.add(key);
    const controller = new AbortController();
    const pending = { controller, level, redraw: false };
    this.fetches.set(key, pending);
    this.pyramid
      .getTile(level, tileX, tileY, controller.signal)
      .then((data) => {
        this.fetches.delete(key); // left the fetch phase
        // Torn down, or cancelled after the fetch resolved: drop it rather than
        // upload a tile the user has panned away from.
        if (this.destroyed || controller.signal.aborted) {
          this.inflight.delete(key);
          if (!this.destroyed && pending.redraw) this.onTileLoaded();
          return;
        }
        const { width, height } = tilePixelDims(geom, tileX, tileY);
        // Tile dims are derived from the manifest's 256-px tiling; if the decoded
        // length disagrees (e.g. a pyramid with a non-256 fpack tile size), the
        // R32F upload would be undersized and sample as opaque black. Skip with a
        // warning rather than render a wrong tile.
        if (data.length !== width * height) {
          console.warn(
            `TileManager: tile ${key} decoded length ${data.length} != ${width}×${height}; skipping upload`,
          );
          this.inflight.delete(key);
          return;
        }
        // Defer the GPU upload to flushUploads (frame-budgeted). The key stays in
        // `inflight` until uploaded so it is not re-requested while it waits.
        this.pendingUploads.push({ level, key, data, width, height });
        this.onTileLoaded();
      })
      .catch((err: unknown) => {
        this.fetches.delete(key);
        this.inflight.delete(key);
        // A cancelled fetch (pan-away) is expected, not a failure — stay quiet.
        if (this.destroyed) return;
        if (pending.redraw) this.onTileLoaded();
        if (controller.signal.aborted) return;
        if (isAbortError(err)) {
          // Aborted, but not by US: this request was de-duplicated onto another
          // caller's fetch (e.g. the previous source's manager) and inherited its
          // cancellation. Nothing schedules a redraw for it here.
          noteDiagEvent('tile-foreign-abort', key);
          return;
        }
        noteDiagEvent('tile-load-failed', `${key} — ${err instanceof Error ? err.message : String(err)}`);
        console.warn(`TileManager: failed to load tile ${key}:`, err);
      });
  }

  /**
   * Abort in-flight FETCHES the current frame no longer wants (P6a + P6b):
   *
   *  - At `level` (the displayed level): any fetch whose key is not in `retain`
   *    (the visible + prefetch-ring tiles) — a tile that scrolled out of the
   *    retention region before it finished loading.
   *  - At any level NOT in `keepLevels`: every fetch. The manager only ever
   *    issues fetches at the displayed level, its prefetched parent, and the
   *    pinned floor, so a fetch at any other level is a leftover from a level
   *    the camera has since moved past — a fast multi-level zoom requests
   *    visible tiles at every level it crosses, and those uncancelled fetches
   *    otherwise keep competing with the target level for bandwidth and decode
   *    slots (the "stuck at low resolution after a fast zoom" stall). The
   *    caller lists the levels still wanted; fetches there are kept unfiltered
   *    (their retention isn't tracked per-key).
   *
   * Drop stale queued uploads too. Decoded pixels can still be reused from
   * the RAM cache. Aborted fetches retain ownership until their handlers run.
   *
   * `level`, `retain` (`tileKey`s) and `keepLevels` are reference-grid; a nested
   * band maps them to its own tiles. Several reference levels can share one band
   * level (every level finer than the band's native maps to its level 0), so a
   * band level reached from any kept level other than `level` is kept whole.
   */
  cancelExcept(level: number, retain: Set<string>, keepLevels: readonly number[]): void {
    const shownLevel = this.bandLevel(level);
    let bandRetain = retain;
    if (this.levelOffset !== 0) {
      bandRetain = new Set<string>();
      for (const key of retain) {
        const [z, x, y] = key.split('/').map(Number);
        if (z === level) bandRetain.add(this.keyFor(z!, x!, y!));
      }
    }
    const keepBand = new Set<number>();
    for (const z of keepLevels) if (z !== level) keepBand.add(this.bandLevel(z));
    const wanted = (key: string, z: number) =>
      keepBand.has(z) || (z === shownLevel && bandRetain.has(key));
    for (const [key, f] of this.fetches) {
      if (!wanted(key, f.level)) f.controller.abort();
    }
    // Compact in place, preserving queue order and releasing discarded buffers.
    let kept = 0;
    for (const u of this.pendingUploads) {
      if (wanted(u.key, u.level)) this.pendingUploads[kept++] = u;
      else this.inflight.delete(u.key);
    }
    this.pendingUploads.length = kept;
  }

  /**
   * Upload up to `budget` queued tiles to the GPU (marking them resident this
   * frame) and return the number still queued. The viewer calls this once per
   * frame; when the return is > 0 it schedules another frame to drain the rest.
   */
  flushUploads(budget: number, now = 0): number {
    if (this.destroyed) return 0;
    let uploaded = 0;
    while (uploaded < budget && this.pendingUploads.length > 0) {
      const u = this.pendingUploads.shift()!;
      this.inflight.delete(u.key);
      const texture = createTileTexture(this.gl, u.width, u.height, u.data);
      this.textures.set(u.key, {
        texture,
        width: u.width,
        height: u.height,
        lastVisibleFrame: this.frame,
        uploadedAt: now,
      });
      uploaded++;
    }
    return this.pendingUploads.length;
  }

  /** Evict textures no longer needed, per `selectEvictions`. */
  evict(maxIdle: number): void {
    if (this.textures.size === 0) return;
    // Under budget only idle expiry applies. Avoid allocating and sorting
    // per-texture records for each band on every frame.
    if (this.textures.size <= this.budget) {
      for (const [key, t] of this.textures) {
        if (this.frame - t.lastVisibleFrame > maxIdle) {
          this.gl.deleteTexture(t.texture);
          this.textures.delete(key);
        }
      }
      return;
    }
    const entries: EvictionEntry[] = [];
    for (const [key, t] of this.textures) {
      entries.push({ key, lastVisibleFrame: t.lastVisibleFrame });
    }
    for (const key of selectEvictions(entries, this.budget, this.frame, maxIdle)) {
      const t = this.textures.get(key);
      if (t !== undefined) {
        this.gl.deleteTexture(t.texture);
        this.textures.delete(key);
      }
    }
  }

  /** Number of resident textures (diagnostics/tests). */
  get residentCount(): number {
    return this.textures.size;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unregisterGauge();
    for (const f of this.fetches.values()) f.controller.abort();
    this.fetches.clear();
    for (const t of this.textures.values()) this.gl.deleteTexture(t.texture);
    this.textures.clear();
    this.inflight.clear();
    this.warmed.clear();
    this.coverage.clear();
    this.pendingUploads.length = 0;
  }
}
