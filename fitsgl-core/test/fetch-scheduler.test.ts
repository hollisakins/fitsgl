import { describe, expect, it } from 'vitest';
import { FetchScheduler } from '../src/fpack/fetch-scheduler.js';
import { TileEngine, isAbortError } from '../src/fpack/tile-source.js';
import type { RangeFetcher } from '../src/fpack/fpack-file.js';
import { MANIFEST_URL, manifestFetch, fixtureRangeFetcher, readFixtureFloat32, firstFloatMismatch } from './helpers.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('FetchScheduler', () => {
  it('never runs more than maxConcurrent tasks at once', async () => {
    const s = new FetchScheduler(2);
    const gates = [deferred<number>(), deferred<number>(), deferred<number>()];
    let running = 0;
    let peak = 0;
    const runs = gates.map((g, i) =>
      s.run(s.ticket(), undefined, `t${i}`, async () => {
        peak = Math.max(peak, ++running);
        const v = await g.promise;
        running--;
        return v;
      }),
    );
    await tick();
    expect(running).toBe(2);
    gates[0]!.resolve(0);
    await tick();
    expect(running).toBe(2); // the third took the freed slot
    gates[1]!.resolve(1);
    gates[2]!.resolve(2);
    expect(await Promise.all(runs)).toEqual([0, 1, 2]);
    expect(peak).toBe(2);
  });

  it('drops a request aborted while waiting without ever starting it', async () => {
    const s = new FetchScheduler(1);
    const gate = deferred<void>();
    const blocker = s.run(s.ticket(), undefined, 'blocker', () => gate.promise);
    const ac = new AbortController();
    let started = false;
    const queued = s.run(s.ticket(), ac.signal, 'queued', async () => {
      started = true;
    });
    ac.abort();
    expect(isAbortError(await queued.catch((e: unknown) => e))).toBe(true);
    gate.resolve();
    await blocker;
    await tick();
    expect(started).toBe(false);
  });

  it('lets a started task finish when its caller aborts', async () => {
    const s = new FetchScheduler(1);
    const gate = deferred<string>();
    const ac = new AbortController();
    let taskSignalAborted = true;
    const run = s.run(s.ticket(), ac.signal, 't', async (signal) => {
      const v = await gate.promise;
      taskSignalAborted = signal.aborted;
      return v;
    });
    await tick();
    ac.abort();
    gate.resolve('bytes');
    expect(await run).toBe('bytes');
    expect(taskSignalAborted).toBe(false);
  });

  it('serves the newest request batch first, in request order within a batch', async () => {
    const s = new FetchScheduler(1);
    const gate = deferred<void>();
    const order: string[] = [];
    const task = (name: string) => async (): Promise<void> => {
      order.push(name);
    };
    const blocker = s.run(s.ticket(), undefined, 'blocker', () => gate.promise);
    // Batch A (an old frame), then — after the synchronous burst ends — batch B.
    const a = [s.ticket(), s.ticket()];
    const pa = a.map((t, i) => s.run(t, undefined, `a${i}`, task(`a${i}`)));
    await tick();
    const b = [s.ticket(), s.ticket()];
    const pb = b.map((t, i) => s.run(t, undefined, `b${i}`, task(`b${i}`)));
    gate.resolve();
    await Promise.all([blocker, ...pa, ...pb]);
    expect(order).toEqual(['b0', 'b1', 'a0', 'a1']);
  });

  it('times out a stalled task, aborting its signal and freeing the slot', async () => {
    const s = new FetchScheduler(1, 20);
    const stalled = s.run(
      s.ticket(),
      undefined,
      'stalled',
      (signal) => new Promise<void>((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    );
    const next = s.run(s.ticket(), undefined, 'next', async () => 'ok');
    await expect(stalled).rejects.toThrow(/timed out/);
    expect(await next).toBe('ok');
  });
});

describe('TileEngine — fetch queue semantics', () => {
  const z1Decoded = readFixtureFloat32('z1_decoded.bin');

  /** Fixture fetcher whose TILE-bytes fetches (the ones carrying a signal) wait on a gate. */
  function gatedFetcher(): { fetch: RangeFetcher; gate: Deferred<void>; tileFetches: () => number } {
    const base = fixtureRangeFetcher().fetch;
    const gate = deferred<void>();
    let n = 0;
    return {
      gate,
      tileFetches: () => n,
      fetch: async (url, start, end, signal) => {
        if (signal === undefined) return base(url, start, end);
        n++;
        await gate.promise;
        return base(url, start, end);
      },
    };
  }
  const load = (rangeFetch: RangeFetcher, maxConcurrent = 16): Promise<TileEngine> =>
    TileEngine.load(MANIFEST_URL, {
      fetchImpl: manifestFetch(),
      rangeFetch,
      blobStore: null,
      fetchScheduler: new FetchScheduler(maxConcurrent),
    });

  it('an abort after the fetch started rejects the caller but the tile still lands in the cache', async () => {
    const f = gatedFetcher();
    const engine = await load(f.fetch);
    const ac = new AbortController();
    const p = engine.getTile(1, 0, 0, ac.signal);
    while (f.tileFetches() === 0) await tick(); // on the wire
    ac.abort();
    expect(isAbortError(await p.catch((e: unknown) => e))).toBe(true);
    expect(engine.peekTile(1, 0, 0)).toBeUndefined();
    f.gate.resolve();
    // A pan-back joins the still-running job instead of fetching again.
    const tile = await engine.getTile(1, 0, 0);
    expect(firstFloatMismatch(tile, z1Decoded, 0)).toBe(-1);
    expect(f.tileFetches()).toBe(1);
    expect(engine.peekTile(1, 0, 0)).toBe(tile);
  });

  it('an abort while queued never reaches the network, and a re-request starts fresh', async () => {
    const f = gatedFetcher();
    const engine = await load(f.fetch, 1);
    const blocker = engine.getTile(0, 0, 0); // takes the only slot
    while (f.tileFetches() === 0) await tick();
    const ac = new AbortController();
    const queued = engine.getTile(1, 0, 0, ac.signal);
    await tick();
    ac.abort();
    expect(isAbortError(await queued.catch((e: unknown) => e))).toBe(true);
    const again = engine.getTile(1, 0, 0); // must not join the dropped job
    f.gate.resolve();
    await blocker;
    expect(firstFloatMismatch(await again, z1Decoded, 0)).toBe(-1);
    expect(f.tileFetches()).toBe(2); // blocker + the re-request; the dropped one never fetched
  });

  it("a caller that joins a job does not inherit another caller's abort", async () => {
    const f = gatedFetcher();
    const engine = await load(f.fetch, 1);
    const blocker = engine.getTile(0, 0, 0);
    while (f.tileFetches() === 0) await tick();
    const ac = new AbortController();
    const first = engine.getTile(1, 0, 0, ac.signal); // queued
    const second = engine.getTile(1, 0, 0, new AbortController().signal); // joins it
    await tick();
    ac.abort();
    expect(isAbortError(await first.catch((e: unknown) => e))).toBe(true);
    f.gate.resolve();
    await blocker;
    expect(firstFloatMismatch(await second, z1Decoded, 0)).toBe(-1);
  });
});
