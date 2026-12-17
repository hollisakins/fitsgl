import { describe, it, expect } from 'vitest';
import {
  IDENTITY_TEX_TRANSFORM,
  TileManager,
  bandTexTransform,
  bandTileFor,
  bandWorldGeoms,
  compositeMaxLevel,
  tileWorldRect,
  type LevelGeom,
} from '../src/renderer/tile-manager.js';
import type { TilePyramid } from '../src/fpack/tile-source.js';

function fakeGl(): WebGL2RenderingContext {
  const obj: Record<string, unknown> = {};
  for (const [i, name] of [
    'TEXTURE_2D', 'R32F', 'RED', 'FLOAT', 'NEAREST', 'CLAMP_TO_EDGE',
    'TEXTURE_MIN_FILTER', 'TEXTURE_MAG_FILTER', 'TEXTURE_WRAP_S', 'TEXTURE_WRAP_T',
  ].entries()) obj[name] = i + 1;
  obj.createTexture = (): WebGLTexture => ({}) as WebGLTexture;
  obj.bindTexture = (): void => {};
  obj.texImage2D = (): void => {};
  obj.texParameteri = (): void => {};
  obj.deleteTexture = (): void => {};
  return obj as unknown as WebGL2RenderingContext;
}

function geoms(native: number, levels: number): Map<number, LevelGeom> {
  const m = new Map<number, LevelGeom>();
  for (let z = 0; z <= levels; z++) {
    const s = Math.floor(native / 2 ** z);
    const n = Math.ceil(s / 256);
    m.set(z, { z, levelW: s, levelH: s, nTilesX: n, nTilesY: n });
  }
  return m;
}

/** Fake pyramid recording getTile calls; tiles sized from `g`. */
function fakePyramid(g: Map<number, LevelGeom>, calls: string[]): TilePyramid {
  return {
    getTile: (z: number, x: number, y: number) => {
      calls.push(`${z}/${x}/${y}`);
      const geom = g.get(z)!;
      const w = Math.min(256, geom.levelW - x * 256);
      const h = Math.min(256, geom.levelH - y * 256);
      return Promise.resolve(new Float32Array(w * h));
    },
    hasTile: () => true,
    getManifest: () => ({
      levels: [...g.values()].map((l) => ({
        z: l.z,
        supertiles: [{ tile_origin: [0, 0], tile_count: [l.nTilesX, l.nTilesY] }],
      })),
    }),
  } as unknown as TilePyramid;
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('bandTileFor — reference tile → nested band tile', () => {
  it('is the identity at offset 0', () => {
    expect(bandTileFor(3, 5, 7, 0)).toEqual({ level: 3, tileX: 5, tileY: 7 });
  });
  it('shifts levels by the offset at and above it', () => {
    expect(bandTileFor(1, 5, 7, 1)).toEqual({ level: 0, tileX: 5, tileY: 7 });
    expect(bandTileFor(4, 2, 1, 2)).toEqual({ level: 2, tileX: 2, tileY: 1 });
  });
  it('maps finer reference levels into the containing band level-0 tile', () => {
    expect(bandTileFor(0, 5, 7, 1)).toEqual({ level: 0, tileX: 2, tileY: 3 });
    expect(bandTileFor(0, 5, 7, 2)).toEqual({ level: 0, tileX: 1, tileY: 1 });
    expect(bandTileFor(1, 5, 7, 2)).toEqual({ level: 0, tileX: 2, tileY: 3 });
  });
});

describe('bandTexTransform — per-channel transform in band texels', () => {
  it('is the identity sentinel when the texture covers the source rect exactly', () => {
    const r = { x0: 256, y0: 512, x1: 512, y1: 700 };
    expect(bandTexTransform(r, { rect: r, texel: 1 })).toEqual([...IDENTITY_TEX_TRANSFORM]);
    expect(IDENTITY_TEX_TRANSFORM).toEqual([0, 0, 0, 0]);
  });
  it('selects the right quarter of a 2×-coarse level-0 tile at reference level 0', () => {
    const ref = new Map([[0, { z: 0, levelW: 1024, levelH: 1024, nTilesX: 4, nTilesY: 4 }]]);
    const band = bandWorldGeoms(new Map([[0, { z: 0, levelW: 512, levelH: 512, nTilesX: 2, nTilesY: 2 }]]), 1);
    const src = tileWorldRect(ref.get(0)!, 3, 2); // world [768,1024) × [512,768)
    const tex = tileWorldRect(band.get(0)!, 1, 1); // world [512,1024)²
    expect(tex).toEqual({ x0: 512, y0: 512, x1: 1024, y1: 1024 });
    // 128 coarse texels across, starting at texel (128, 0) of the band tile.
    expect(bandTexTransform(src, { rect: tex, texel: 2 })).toEqual([128, 128, 128, 0]);
  });
  it('keeps a fractional extent for a reference tile ending mid coarse pixel', () => {
    // Fine level 0 is 1101 px tall: its last tile row is 77 px = 38.5 coarse px.
    const src = tileWorldRect({ z: 0, levelW: 300, levelH: 1101, nTilesX: 2, nTilesY: 5 }, 0, 4);
    const tex = tileWorldRect({ z: 1, levelW: 150, levelH: 551, nTilesX: 1, nTilesY: 3 }, 0, 2);
    const [, ey, , oy] = bandTexTransform(src, { rect: tex, texel: 2 });
    expect(ey).toBe(38.5);
    expect(oy).toBe(0);
  });
  it('runs past the texture where a coarse band is one pixel short at the far edge', () => {
    const srcEdge = tileWorldRect({ z: 1, levelW: 300, levelH: 300, nTilesX: 2, nTilesY: 2 }, 1, 1);
    const texEdge = tileWorldRect({ z: 1, levelW: 299, levelH: 299, nTilesX: 2, nTilesY: 2 }, 1, 1);
    const [ex, , ox] = bandTexTransform(srcEdge, { rect: texEdge, texel: 2 });
    expect(ox).toBe(0);
    expect(ex).toBe(44); // the texture holds 43: the last reference column is no data
  });
});

describe('compositeMaxLevel', () => {
  it('caps the reference depth at the shallowest band (after its offset)', () => {
    expect(compositeMaxLevel(3, [{ maxLevel: 3, offset: 0 }])).toBe(3);
    expect(compositeMaxLevel(3, [{ maxLevel: 2, offset: 1 }])).toBe(3);
    expect(compositeMaxLevel(3, [{ maxLevel: 1, offset: 1 }])).toBe(2);
    expect(compositeMaxLevel(1, [{ maxLevel: 0, offset: 3 }])).toBe(1);
  });
});

describe('TileManager with a level offset (nested coarse band)', () => {
  const band = geoms(1024, 2); // 2× coarse of a 2048 reference (levels 0..3)

  it('dedupes the 4 reference tiles that share one band level-0 tile', async () => {
    const calls: string[] = [];
    const mgr = new TileManager(fakeGl(), fakePyramid(band, calls), band, 200, () => {}, 1);
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) mgr.request(0, x, y);
    mgr.request(1, 0, 0); // reference level 1 ≡ band level 0, same tile
    await settle();
    expect(calls).toEqual(['0/0/0']);
    mgr.flushUploads(8);
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) expect(mgr.has(0, x, y)).toBe(true);
    expect(mgr.has(1, 0, 0)).toBe(true);
    expect(mgr.has(0, 2, 0)).toBe(false);
    expect(mgr.acquire(0, 1, 1)).toBe(mgr.acquire(1, 0, 0));
    expect(mgr.residentCount).toBe(1);
  });

  it('requests band level j for reference level j + k', async () => {
    const calls: string[] = [];
    const mgr = new TileManager(fakeGl(), fakePyramid(band, calls), band, 200, () => {}, 1);
    mgr.request(3, 0, 0);
    mgr.request(2, 1, 1);
    await settle();
    expect(calls.sort()).toEqual(['1/1/1', '2/0/0']);
  });

  it('is never absent at reference levels finer than its native, and is absent past its grid', () => {
    const mgr = new TileManager(fakeGl(), fakePyramid(band, []), band, 200, () => {}, 1);
    expect(mgr.absent(0, 7, 7)).toBe(false); // ref level 0 tile (7,7) → band (0,3,3)
    expect(mgr.absent(0, 8, 0)).toBe(true); // past the grid
    expect(mgr.absent(4, 0, 0)).toBe(true); // band has no level 3
  });

  it('textureFrame gives the band tile in reference world pixels', () => {
    const mgr = new TileManager(fakeGl(), fakePyramid(band, []), band, 200, () => {}, 1);
    expect(mgr.textureFrame(0, 3, 2)).toEqual({ rect: { x0: 512, y0: 512, x1: 1024, y1: 1024 }, texel: 2 });
    expect(mgr.textureFrame(1, 1, 1)).toEqual({ rect: { x0: 512, y0: 512, x1: 1024, y1: 1024 }, texel: 2 });
    expect(mgr.textureFrame(2, 0, 0)).toEqual({ rect: { x0: 0, y0: 0, x1: 1024, y1: 1024 }, texel: 4 });
    expect(mgr.maxBandLevel).toBe(2);
  });

  it('cancelExcept maps retained reference keys onto band tiles', async () => {
    const calls: string[] = [];
    const mgr = new TileManager(fakeGl(), fakePyramid(band, calls), band, 200, () => {}, 1);
    mgr.request(0, 0, 0); // band 0/0/0
    mgr.request(0, 4, 4); // band 0/2/2
    mgr.request(3, 0, 0); // band 2/0/0 (a kept level)
    await settle();
    mgr.cancelExcept(0, new Set(['0/1/1']), [0, 3]);
    mgr.flushUploads(8);
    expect(mgr.has(0, 0, 0)).toBe(true); // retained via ref (0,1,1) → band (0,0,0)
    expect(mgr.has(0, 4, 4)).toBe(false); // dropped
    expect(mgr.has(3, 0, 0)).toBe(true); // kept level
  });

  it('keeps a whole band level reached from another kept level', async () => {
    const calls: string[] = [];
    const mgr = new TileManager(fakeGl(), fakePyramid(band, calls), band, 200, () => {}, 2);
    mgr.request(0, 8, 8); // band 0/2/2
    await settle();
    // shown level 0 and kept level 1 both map to band level 0 → unfiltered
    mgr.cancelExcept(0, new Set(), [0, 1]);
    mgr.flushUploads(8);
    expect(mgr.has(0, 8, 8)).toBe(true);
  });
});
