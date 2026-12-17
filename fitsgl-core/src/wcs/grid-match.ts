/**
 * Grid compatibility for RGB compositing (M4, decisions D7/D9).
 *
 * Two single-band pyramids can be composited into one color image only if they
 * share an identical pixel grid — same array shape AND the same pixel→sky
 * mapping — because the renderer samples all three channels at ONE shared
 * texcoord (the vertex shader has a single `u_uv`/`v_uv`) and does NO in-browser
 * resampling (D7). This module is the AUTHORITATIVE compatibility gate: it
 * verifies that property structurally from each band's parsed WCS + exact shape,
 * reusing the astropy-validated `parseWcs`/`pixToSky` (so no new coordinate
 * engine, D4). It is pure — no GL, no DOM — and unit-tested against
 * astropy-emitted fixtures.
 *
 * The dataset manifest's `gridHash` (written by `fitsgl`) is only a coarse
 * Python-side GROUPING hint for a band picker; it is never the gate, so the
 * client never reproduces that hash byte-for-byte. The gate here is a numeric
 * tolerance compare (no rounding-bucket cliff): exact integer shape, exact
 * CTYPE, and great-circle sky agreement at the four image corners + centre
 * within a small fraction of a pixel.
 *
 * NARROW EXCEPTION (nested pixel scales, below): `nestedGridOffset` also admits a
 * band whose grid is EXACTLY a `2^k`-coarser lattice of the reference — same
 * projection and tangent point, CD scaled by `2^k`, pixel corners aligned — which
 * the renderer composites by NEAREST upsampling at draw time (e.g. MIRI 60 mas
 * under NIRCam 30 mas). Nothing is resampled at build time and no other grid
 * pairing is admitted: a lattice offset by half a coarse pixel, rotation, a
 * non-power-of-two scale, another tangent point or projection stay refused. This
 * does not reopen reprojection (SP7) or general in-browser resampling (D7).
 */

import { parseWcs, pixToSky, type TanWcs } from './tan.js';
import { angularSeparationDeg } from './separation.js';

/**
 * Maximum sky disagreement allowed between two bands at a sampled point,
 * expressed as a fraction of a pixel (anchored to the band's own WCS pixel
 * scale, so the gate is resolution-independent). A half-pixel registration
 * offset — the canonical misregistration that would smear a NEAREST composite —
 * is 0.5 px, ten times this threshold, so it is always rejected; genuinely
 * co-gridded bands agree to a tiny fraction of a pixel (≈ float noise) and pass.
 * A fixed *absolute* tolerance would silently false-match a half-pixel offset on
 * a sub-milli-arcsec/px grid — this fraction holds at any scale.
 */
export const GRID_MATCH_SUBPIXEL_FRACTION = 0.05;

/** A band's grid identity: its flat FITS WCS dict and native `[H, W]` shape. */
export interface GridSpec {
  wcs: Record<string, unknown>;
  shape: readonly [number, number];
}

/** Mean pixel scale (arcsec/px) from a CD matrix: √|det(CD)| · 3600. */
function pixelScaleArcsec(wcs: TanWcs): number {
  const [a, b, c, d] = wcs.cd;
  return Math.sqrt(Math.abs(a * d - b * c)) * 3600;
}

function ctype(wcs: Record<string, unknown>, key: string): string {
  const v = wcs[key];
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

/**
 * Whether two bands share a composite-ready grid. Requires:
 *   - exact integer shape equality (never rounded — an off-by-one shape trims to
 *     different per-level tile counts and would silently mis-register coarse
 *     tiles), and
 *   - either both bands lack a usable WCS (then they are aligned by the pixel
 *     grid alone), or both have one with identical CTYPE and sky positions
 *     agreeing at the four corners + centre within `GRID_MATCH_SUBPIXEL_FRACTION`
 *     of a pixel (the threshold is anchored to the finer band's pixel scale).
 *
 * A band with a usable WCS is never matched against one without (one is
 * sky-registered, the other is not — refuse rather than guess).
 */
export function gridsMatch(a: GridSpec, b: GridSpec): boolean {
  // Exact integer shape — the structural precondition for identical tiling.
  if (a.shape[0] !== b.shape[0] || a.shape[1] !== b.shape[1]) return false;

  const wa = parseWcs(a.wcs);
  const wb = parseWcs(b.wcs);
  // Both pixel-only: identical shape ⟹ identical grid (nothing sky to disagree on).
  if (wa === null && wb === null) return true;
  // Exactly one carries sky information — ambiguous, reject.
  if (wa === null || wb === null) return false;

  // Identical projection/axis types.
  if (ctype(a.wcs, 'CTYPE1') !== ctype(b.wcs, 'CTYPE1')) return false;
  if (ctype(a.wcs, 'CTYPE2') !== ctype(b.wcs, 'CTYPE2')) return false;

  // Tolerance is a fraction of a pixel, scaled by the finer band's pixel scale,
  // so a half-pixel offset is rejected at any resolution (not just coarse grids).
  const scale = Math.min(pixelScaleArcsec(wa), pixelScaleArcsec(wb));
  const toleranceArcsec = scale * GRID_MATCH_SUBPIXEL_FRACTION;

  const [h, w] = a.shape;
  // World-pixel corners + centre. World coords are 0-based with the imaged area
  // spanning [0, W] × [0, H]; `pixToSky` applies the half-pixel centre shift.
  const samples: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [w, 0],
    [0, h],
    [w, h],
    [w / 2, h / 2],
  ];
  for (const [x, y] of samples) {
    const sa = pixToSky(wa, x, y);
    const sb = pixToSky(wb, x, y);
    if (angularSeparationDeg(sa, sb) * 3600 > toleranceArcsec) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Nested grids (a narrow, exact exception to D7's "no in-browser resampling")
// ---------------------------------------------------------------------------

/**
 * Largest scale ratio `2^k` the nested match considers (k ≤ 6, i.e. 64×). Real
 * mixed-scale datasets are 2× (NIRCam 30 mas / MIRI 60 mas) or 4×; the cap only
 * bounds the search and refuses absurd pairings.
 */
export const NEST_MAX_LEVEL_OFFSET = 6;

/**
 * Relative tolerance on each CD-matrix element when testing `CD_band = 2^k·CD_ref`.
 * Loose enough for header round-trip noise (~1e-12 relative), far tighter than any
 * genuinely different scale. The sky check below is the authoritative gate; this
 * only rejects obviously non-nested scales early.
 */
const NEST_CD_RTOL = 1e-6;

/**
 * How a coarser band's grid sits inside a finer reference grid, if it does:
 * `k` such that ONE band pixel is EXACTLY a `2^k × 2^k` block of reference pixels
 * with pixel corners aligned at the origin — so band pixel `(i, j)` covers
 * reference world pixels `[2^k·i, 2^k·(i+1)) × [2^k·j, 2^k·(j+1))`. That is the
 * structural property that lets the renderer draw the band on the reference grid
 * by NEAREST upsampling at draw time (band level `j` ≡ reference level `j + k`),
 * with no resampling and no new coordinate engine.
 *
 * Returns `0` for grids that already match (`gridsMatch`), the offset `k ≥ 1` for
 * a nested coarser band, or `null` for anything else — a different projection,
 * tangent point or orientation, a non-power-of-two scale ratio, a band FINER than
 * the reference (call with the arguments swapped), or a lattice that is offset
 * (e.g. half a coarse pixel, i.e. one odd reference pixel — the Campfire trap).
 * Requires, beyond what `gridsMatch` checks:
 *
 *   - identical CTYPE and CRVAL (same tangent plane), `CD_band = 2^k · CD_ref`;
 *   - the band's native shape within ONE pixel of the reference's level-`k` shape
 *     (`floor(N / 2^k)`): the downsampler trims odd remainders while a natively
 *     coarse mosaic may round up, so the far edge can differ by one coarse pixel —
 *     the renderer treats the missing strip as no data;
 *   - sky agreement, after mapping band world `(x, y)` → reference world
 *     `(2^k·x, 2^k·y)`, at the band's four corners + centre within
 *     `GRID_MATCH_SUBPIXEL_FRACTION` of a REFERENCE pixel. A lattice offset by one
 *     reference pixel is 20× that threshold, so it is refused cleanly.
 *
 * The same one-pixel shape tolerance applies at `k = 0` when the strict
 * `gridsMatch` fails only on shape, so "nests with" stays transitive across a
 * family (two coarse bands each nested in one fine band are co-gridded with each
 * other up to that edge pixel). Bands without a usable WCS nest only when they
 * match exactly (`k = 0`). Pure — no GL, no DOM.
 */
export function nestedGridOffset(ref: GridSpec, band: GridSpec): number | null {
  if (gridsMatch(ref, band)) return 0;
  const wr = parseWcs(ref.wcs);
  const wb = parseWcs(band.wcs);
  if (wr === null || wb === null) return null;
  if (ctype(ref.wcs, 'CTYPE1') !== ctype(band.wcs, 'CTYPE1')) return null;
  if (ctype(ref.wcs, 'CTYPE2') !== ctype(band.wcs, 'CTYPE2')) return null;

  const refScale = pixelScaleArcsec(wr);
  const toleranceArcsec = refScale * GRID_MATCH_SUBPIXEL_FRACTION;
  // Same tangent point: CRVAL agreement within the sub-pixel tolerance.
  const crvalSep = angularSeparationDeg(
    { ra: wr.crval1, dec: wr.crval2 },
    { ra: wb.crval1, dec: wb.crval2 },
  );
  if (crvalSep * 3600 > toleranceArcsec) return null;

  // Power-of-two scale ratio, element-wise on CD (also pins orientation/flip).
  const ratio = pixelScaleArcsec(wb) / refScale;
  if (!(ratio > 0) || !Number.isFinite(ratio)) return null;
  const k = Math.round(Math.log2(ratio));
  if (k < 0 || k > NEST_MAX_LEVEL_OFFSET) return null;
  const f = 2 ** k;
  const cdMax = Math.max(...wr.cd.map((v) => Math.abs(v)));
  for (let i = 0; i < 4; i++) {
    if (Math.abs(wb.cd[i] - f * wr.cd[i]) > NEST_CD_RTOL * f * cdMax) return null;
  }

  // Shape: within one pixel of the reference's level-k shape (floor, as the
  // pyramid's downsampler trims).
  const [hr, wr0] = ref.shape;
  const [hb, wb0] = band.shape;
  if (Math.abs(hb - Math.floor(hr / f)) > 1 || Math.abs(wb0 - Math.floor(wr0 / f)) > 1) return null;

  // Sky agreement with band world (x, y) ≡ reference world (f·x, f·y).
  const samples: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [wb0, 0],
    [0, hb],
    [wb0, hb],
    [wb0 / 2, hb / 2],
  ];
  for (const [x, y] of samples) {
    const sb = pixToSky(wb, x, y);
    const sr = pixToSky(wr, f * x, f * y);
    if (angularSeparationDeg(sb, sr) * 3600 > toleranceArcsec) return null;
  }
  return k;
}

/**
 * Whether two bands belong to the same nesting family: one nests in the other
 * (either direction). Symmetric. `null`-safe wrapper over `nestedGridOffset`.
 */
export function gridsNest(a: GridSpec, b: GridSpec): boolean {
  return nestedGridOffset(a, b) !== null || nestedGridOffset(b, a) !== null;
}

/** Mean pixel scale of a grid (arcsec/px), `Infinity` without a usable WCS. */
function specScale(spec: GridSpec): number {
  const w = parseWcs(spec.wcs);
  return w === null ? Infinity : pixelScaleArcsec(w);
}

/**
 * Composite family ids (0-based, by first appearance) for bands with grids
 * `specs` and co-grid `groups`: bands that are co-gridded or nest into one finest
 * grid. Mirrors the producer's `assign_grid_families` (fitsgl-py `grid_nest.py`):
 * every family has a ROOT, its finest grid, that every member nests into — so any
 * subset of a family composites on the root grid. Same-group bands always share a
 * family. Grids are visited finest first (ties in declaration order) and each
 * joins the first family whose root it nests into, else founds one. Advisory: the
 * renderer re-checks the full pyramids (`nestingOffset`) at composite time. Pure.
 */
export function gridFamilies(specs: readonly GridSpec[], groups: readonly number[]): number[] {
  const rep = new Map<number, number>();
  groups.forEach((g, i) => {
    if (!rep.has(g)) rep.set(g, i);
  });
  const scale = new Map<number, number>();
  for (const [g, i] of rep) scale.set(g, specScale(specs[i]!));
  const order = [...rep.keys()].sort((a, b) => scale.get(a)! - scale.get(b)! || rep.get(a)! - rep.get(b)!);
  const roots: number[] = [];
  const rootOf = new Map<number, number>();
  for (const g of order) {
    const band = specs[rep.get(g)!]!;
    let root = roots.find((r) => nestedGridOffset(specs[rep.get(r)!]!, band) !== null);
    if (root === undefined) {
      roots.push(g);
      root = g;
    }
    rootOf.set(g, root);
  }
  const ids = new Map<number, number>();
  return groups.map((g) => {
    const r = rootOf.get(g)!;
    if (!ids.has(r)) ids.set(r, ids.size);
    return ids.get(r)!;
  });
}
