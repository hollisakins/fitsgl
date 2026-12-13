// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { TilePyramid } from '../src/fpack/tile-source.js';
import { FitsViewer } from '../src/renderer/viewer.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Exercise the viewer's frame scheduler, request queue and eviction policy.
// Use a deterministic frame clock and instant RAM hits to expose re-upload loops.
function setup(textureBudget: number) {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    window.setTimeout(() => cb(performance.now()), 16),
  );
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1024;
  const upload = vi.fn();
  const noop = () => {};
  const gl = new Proxy<Record<string, unknown>>({
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    createTexture: () => ({}),
    texImage2D: upload,
  }, { get: (target, key: string) => target[key] ?? noop });
  Object.defineProperty(canvas, 'getContext', { value: () => gl });

  const pixels = new Float32Array(256 * 256);
  const getTile = vi.fn<TilePyramid['getTile']>(async () => pixels);
  const pyramid = {
    getManifest: () => ({
      native_shape: [4096, 4096],
      n_levels: 4,
      levels: [16, 8, 4, 2, 1].map((n, z) => ({
        z,
        shape: [256 * n, 256 * n],
        fpack_tile_count: [n, n],
        wcs: {},
      })),
    }),
    hasTile: () => true,
    prefetchTileIndex: async () => {},
    getTile,
  } as unknown as TilePyramid;
  const onFrame = vi.fn();
  const viewer = new FitsViewer(canvas, pyramid, { textureBudget, onFrame });
  upload.mockClear(); // constructor's 1x1 no-data texture
  return { viewer, getTile, upload, onFrame };
}

it.each([
  // A 4x4 viewport at z0 needs 16 visible tiles and four z1 parents.
  // The 4x4 pinned floor at z2 has its own allowance.
  { level: 0, budget: 24, ring: 4 },
  { level: 0, budget: 40, ring: 20 },
  { level: 0, budget: 8, ring: 0 },
  // At z1 the parent is the pinned floor. All four spare slots go to the ring.
  { level: 1, budget: 20, ring: 4 },
])('stops uploading at rest at z$level with budget $budget', async ({ level, budget, ring }) => {
  const { viewer, getTile, upload, onFrame } = setup(budget);
  try {
    viewer.setZoom(2 ** -level);
    await vi.advanceTimersByTimeAsync(1000);
    const calls = getTile.mock.calls;
    expect(calls.filter(([z]) => z === 2)).toHaveLength(16);
    if (level === 0) expect(calls.filter(([z]) => z === 1)).toHaveLength(4);
    const target = calls.filter(([z]) => z === level).map(([, x, y]) => [x, y]);
    expect(target).toHaveLength(16 + ring);
    const first = level === 0 ? 6 : 2;
    for (let x = first; x < first + 4; x++) {
      for (let y = first; y < first + 4; y++) expect(target).toContainEqual([x, y]);
    }
    expect(upload).toHaveBeenCalledTimes(calls.length);
    onFrame.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onFrame).not.toHaveBeenCalled();
  } finally {
    viewer.destroy();
  }
});
