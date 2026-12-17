/**
 * Shared builders for nested-grid tests: a TAN WCS at a given pixel scale, the
 * exact `_scale_wcs` CRPIX map the Python pipeline uses for a 2^k-coarser grid,
 * and a manifest whose levels follow `build_pyramid` (z = 0..N, level shape =
 * floor(native / 2^z), 256-px tiles, N = ceil(log2(max / 256))).
 */
import type { LevelInfo, Manifest } from '../src/manifest.js';

export const SCALE_30MAS = 0.03 / 3600; // deg/px

export function tanWcs(opts: {
  crpix: readonly [number, number];
  scaleDeg: number;
  crval?: readonly [number, number];
  rotDeg?: number;
}): Record<string, unknown> {
  const [ra, dec] = opts.crval ?? [150.1, 2.2];
  const t = ((opts.rotDeg ?? 0) * Math.PI) / 180;
  const s = opts.scaleDeg;
  return {
    CTYPE1: 'RA---TAN',
    CTYPE2: 'DEC--TAN',
    CRPIX1: opts.crpix[0],
    CRPIX2: opts.crpix[1],
    CRVAL1: ra,
    CRVAL2: dec,
    CD1_1: -s * Math.cos(t),
    CD1_2: s * Math.sin(t),
    CD2_1: s * Math.sin(t),
    CD2_2: s * Math.cos(t),
  };
}

/** `_scale_wcs`'s CRPIX map for a grid downsampled by `f` (pixel-corner aligned). */
export function scaledCrpix(crpix: readonly [number, number], f: number): [number, number] {
  return [crpix[0] / f + (f - 1) / (2 * f), crpix[1] / f + (f - 1) / (2 * f)];
}

export function pyramidLevels(native: readonly [number, number]): number {
  const m = Math.max(native[0], native[1]);
  return m <= 256 ? 0 : Math.ceil(Math.log2(m / 256));
}

/** A `build_pyramid`-shaped manifest (one full-grid supertile per level). */
export function pyramidManifest(
  native: readonly [number, number],
  wcs: Record<string, unknown>,
  scaleArcsec = 0.03,
): Manifest {
  const n = pyramidLevels(native);
  const levels: LevelInfo[] = [];
  for (let z = 0; z <= n; z++) {
    const h = Math.floor(native[0] / 2 ** z);
    const w = Math.floor(native[1] / 2 ** z);
    const tc: [number, number] = [Math.ceil(h / 256), Math.ceil(w / 256)];
    levels.push({
      z,
      filename: `b_z${z}.fits.fz`,
      compression: 'RICE_1',
      lossless: false,
      shape: [h, w],
      fpack_tile_count: tc,
      pixel_scale_arcsec: scaleArcsec * 2 ** z,
      wcs: z === 0 ? wcs : {},
      supertiles: [{ filename: `b_z${z}.fits.fz`, tile_origin: [0, 0], tile_count: [tc[1], tc[0]] }],
    });
  }
  return {
    version: 2,
    source_file: 'b.fits',
    native_shape: [native[0], native[1]],
    fpack_tile_size: 256,
    n_levels: n,
    levels,
  };
}
