import { describe, it, expect } from 'vitest';
import { gridFamilies, gridsMatch, gridsNest, nestedGridOffset, type GridSpec } from '../src/wcs/grid-match.js';
import { pixToSky } from '../src/wcs/tan.js';
import { parseWcs } from '../src/wcs/tan.js';
import {
  finestNestingReference,
  isCompatibleGrid,
  manifestGridSpec,
  nestingOffset,
} from '../src/renderer/render-source.js';
import { buildLevelGeoms } from '../src/renderer/tile-manager.js';
import { SCALE_30MAS, pyramidManifest, scaledCrpix, tanWcs } from './nest-helpers.js';

const C: readonly [number, number] = [1000.5, 800.5];
const FINE_SHAPE: [number, number] = [1600, 2000]; // [H, W]

const fine: GridSpec = { wcs: tanWcs({ crpix: C, scaleDeg: SCALE_30MAS }), shape: FINE_SHAPE };

function coarse(k: number, opts: { shape?: [number, number]; dCrpix?: [number, number] } = {}): GridSpec {
  const f = 2 ** k;
  const [c1, c2] = scaledCrpix(C, f);
  const d = opts.dCrpix ?? [0, 0];
  return {
    wcs: tanWcs({ crpix: [c1 + d[0], c2 + d[1]], scaleDeg: SCALE_30MAS * f }),
    shape: opts.shape ?? [Math.floor(FINE_SHAPE[0] / f), Math.floor(FINE_SHAPE[1] / f)],
  };
}

describe('nestedGridOffset — the nested composite gate', () => {
  it('k = 0 for identical grids (and gridsMatch agrees)', () => {
    expect(nestedGridOffset(fine, fine)).toBe(0);
    expect(gridsMatch(fine, coarse(0))).toBe(true);
    expect(nestedGridOffset(fine, coarse(0))).toBe(0);
  });

  it('k = 1 for a 2×-coarser grid derived with the pipeline CRPIX map', () => {
    expect(nestedGridOffset(fine, coarse(1))).toBe(1);
  });

  it('k = 2 for a 4×-coarser grid', () => {
    expect(nestedGridOffset(fine, coarse(2))).toBe(2);
    // and k = 1 between the 2× and the 4× grids (transitive family)
    expect(nestedGridOffset(coarse(1), coarse(2))).toBe(1);
  });

  it('Campfire 60 mas derivation crpix = (c - 0.5)/2 + 0.5 equals the pipeline map', () => {
    const [a, b] = scaledCrpix(C, 2);
    expect(a).toBeCloseTo((C[0] - 0.5) / 2 + 0.5, 12);
    expect(b).toBeCloseTo((C[1] - 0.5) / 2 + 0.5, 12);
  });

  it('refuses a coarse grid half a coarse pixel (one odd fine pixel) off', () => {
    expect(nestedGridOffset(fine, coarse(1, { dCrpix: [0.5, 0] }))).toBeNull();
    expect(nestedGridOffset(fine, coarse(1, { dCrpix: [0, 0.5] }))).toBeNull();
    expect(nestedGridOffset(fine, coarse(1, { dCrpix: [-0.5, -0.5] }))).toBeNull();
    // a quarter of a coarse pixel too (half a fine pixel)
    expect(nestedGridOffset(fine, coarse(1, { dCrpix: [0.25, 0] }))).toBeNull();
  });

  it('accepts a one-pixel shape difference at the far edge, not two', () => {
    expect(nestedGridOffset(fine, coarse(1, { shape: [801, 1001] }))).toBe(1);
    expect(nestedGridOffset(fine, coarse(1, { shape: [799, 999] }))).toBe(1);
    expect(nestedGridOffset(fine, coarse(1, { shape: [802, 1000] }))).toBeNull();
    expect(nestedGridOffset(fine, coarse(1, { shape: [800, 1002] }))).toBeNull();
    // round(n/2) vs floor(n/2) on an odd native size
    const odd: GridSpec = { wcs: fine.wcs, shape: [1601, 2001] };
    expect(nestedGridOffset(odd, coarse(1, { shape: [801, 1001] }))).toBe(1);
    expect(nestedGridOffset(odd, coarse(1, { shape: [800, 1000] }))).toBe(1);
  });

  it('k = 0 with a one-pixel shape difference nests (gridsMatch stays strict)', () => {
    const b: GridSpec = { wcs: fine.wcs, shape: [1600, 2001] };
    expect(gridsMatch(fine, b)).toBe(false);
    expect(nestedGridOffset(fine, b)).toBe(0);
  });

  it('is directional: a finer band does not nest into a coarser reference', () => {
    expect(nestedGridOffset(coarse(1), fine)).toBeNull();
    expect(gridsNest(coarse(1), fine)).toBe(true);
    expect(gridsNest(fine, coarse(2))).toBe(true);
  });

  it('refuses non-power-of-two scales, rotation, and a different tangent point', () => {
    const f3 = scaledCrpix(C, 3);
    expect(
      nestedGridOffset(fine, { wcs: tanWcs({ crpix: f3, scaleDeg: SCALE_30MAS * 3 }), shape: [533, 666] }),
    ).toBeNull();
    const [c1, c2] = scaledCrpix(C, 2);
    expect(
      nestedGridOffset(fine, { wcs: tanWcs({ crpix: [c1, c2], scaleDeg: SCALE_30MAS * 2, rotDeg: 0.5 }), shape: [800, 1000] }),
    ).toBeNull();
    // Same sky at CRPIX but a different tangent point: shift CRVAL by one coarse
    // pixel and CRPIX by one to compensate — still not the same projection.
    const shifted = tanWcs({ crpix: [c1 - 1, c2], scaleDeg: SCALE_30MAS * 2, crval: [150.1 - 0.06 / 3600 / Math.cos((2.2 * Math.PI) / 180), 2.2] });
    expect(nestedGridOffset(fine, { wcs: shifted, shape: [800, 1000] })).toBeNull();
    expect(nestedGridOffset(fine, { wcs: { ...coarse(1).wcs, CTYPE1: 'RA---SIN' }, shape: [800, 1000] })).toBeNull();
  });

  it('a nested pixel corner lands on the matching fine corner in the sky', () => {
    const wr = parseWcs(fine.wcs)!;
    const wb = parseWcs(coarse(1).wcs)!;
    for (const [x, y] of [[0, 0], [317, 41], [1000, 800]] as const) {
      const a = pixToSky(wb, x, y);
      const b = pixToSky(wr, 2 * x, 2 * y);
      expect(a.ra).toBeCloseTo(b.ra, 10);
      expect(a.dec).toBeCloseTo(b.dec, 10);
    }
  });

  it('WCS-less bands nest only when identical', () => {
    expect(nestedGridOffset({ wcs: {}, shape: [100, 100] }, { wcs: {}, shape: [100, 100] })).toBe(0);
    expect(nestedGridOffset({ wcs: {}, shape: [100, 100] }, { wcs: {}, shape: [50, 50] })).toBeNull();
  });
});

describe('nestingOffset — manifest-level gate (WCS + per-level geometry)', () => {
  const fineM = pyramidManifest(FINE_SHAPE, fine.wcs);
  const coarseM = (k: number, shape?: [number, number], d?: [number, number]) => {
    const c = coarse(k, { shape, dCrpix: d });
    return pyramidManifest(c.shape, c.wcs, 0.03 * 2 ** k);
  };

  it('identical manifests take the unchanged exact path (k = 0)', () => {
    expect(nestingOffset(fineM, fineM)).toBe(0);
    // and the strict same-grid gate still agrees
    expect(isCompatibleGrid(manifestGridSpec(fineM), buildLevelGeoms(fineM), fineM)).toBe(true);
  });

  it('k = 1 and k = 2 with the coarse band one level shallower per step', () => {
    expect(fineM.n_levels).toBe(3);
    expect(coarseM(1).n_levels).toBe(2);
    expect(nestingOffset(fineM, coarseM(1))).toBe(1);
    expect(nestingOffset(fineM, coarseM(2))).toBe(2);
    expect(isCompatibleGrid(manifestGridSpec(fineM), buildLevelGeoms(fineM), coarseM(1))).toBe(false);
  });

  it('accepts a round-up coarse mosaic (one pixel larger at every level it maps)', () => {
    const odd = pyramidManifest([1601, 2001], fine.wcs);
    expect(nestingOffset(odd, coarseM(1, [801, 1001]))).toBe(1);
    expect(nestingOffset(odd, coarseM(1, [800, 1000]))).toBe(1);
  });

  it('refuses the half-coarse-pixel lattice offset', () => {
    expect(nestingOffset(fineM, coarseM(1, undefined, [0.5, 0]))).toBeNull();
  });

  it('refuses a pyramid tiled at a different fpack tile size', () => {
    const c = coarseM(1);
    const bad = { ...c, levels: c.levels.map((l) => ({ ...l, fpack_tile_count: [l.fpack_tile_count[0] * 2, l.fpack_tile_count[1] * 2] as [number, number] })) };
    expect(nestingOffset(fineM, bad)).toBeNull();
  });

  it('finestNestingReference picks the finest grid every band nests into', () => {
    const c1 = coarseM(1);
    const c2 = coarseM(2);
    const id = <T,>(x: T) => x;
    expect(finestNestingReference([c1, fineM], [c1, fineM], id)).toBe(fineM);
    expect(finestNestingReference([c2, c1], [c2, c1], id)).toBe(c1);
    // a reference outside the source (the React layer's family-wide pick)
    expect(finestNestingReference([c2], [c2, c1, fineM], id)).toBe(fineM);
    // same grid: the first band, as before
    const twin = pyramidManifest(FINE_SHAPE, fine.wcs);
    expect(finestNestingReference([fineM, twin], [fineM, twin], id)).toBe(fineM);
    // no common reference
    const other = pyramidManifest(FINE_SHAPE, tanWcs({ crpix: [10.5, 10.5], scaleDeg: SCALE_30MAS }));
    expect(finestNestingReference([fineM, other], [fineM, other], id)).toBeNull();
  });
});

describe('gridFamilies — composite families (mirrors the producer)', () => {
  const fine = { wcs: tanWcs({ crpix: [650.5, 550.5], scaleDeg: SCALE_30MAS }), shape: [1101, 1302] as const };
  const coarse = { wcs: tanWcs({ crpix: scaledCrpix([650.5, 550.5], 2), scaleDeg: 2 * SCALE_30MAS }), shape: [550, 651] as const };
  const coarser = { wcs: tanWcs({ crpix: scaledCrpix([650.5, 550.5], 4), scaleDeg: 4 * SCALE_30MAS }), shape: [275, 325] as const };
  const off = {
    wcs: tanWcs({ crpix: [scaledCrpix([650.5, 550.5], 2)[0] + 0.5, scaledCrpix([650.5, 550.5], 2)[1]], scaleDeg: 2 * SCALE_30MAS }),
    shape: [550, 651] as const,
  };
  it('groups nested scales under the finest grid, numbered by first appearance', () => {
    // Declared coarse-first: the family still roots at the fine grid.
    expect(gridFamilies([coarse, off, fine, coarser, fine], [0, 1, 2, 3, 2])).toEqual([0, 1, 0, 0, 0]);
  });
  it('is the identity on groups for a single-scale dataset', () => {
    expect(gridFamilies([fine, fine], [0, 0])).toEqual([0, 0]);
    expect(gridFamilies([coarse, off], [0, 1])).toEqual([0, 1]);
  });
});
