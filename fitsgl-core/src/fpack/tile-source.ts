/**
 * High-level tile access.
 *
 * `TileEngine` does the real work: load the manifest, lazily open one
 * `FpackFile` per level, decode tiles, and cache decoded `Float32Array`s in an
 * LRU with in-flight de-duplication of concurrent identical requests. It has no
 * dependency on Web Workers, so it is exercised directly by the tests.
 *
 * `TilePyramid` is the public façade. In a browser it offloads a `TileEngine`
 * into a Web Worker (so all fetching/parsing/decompression happens off the main
 * thread, and only transferred `Float32Array`s cross back); without a worker —
 * Node, tests, or `{ useWorker: false }` — it drives a `TileEngine` inline. Both
 * modes present the identical async `getTile` contract.
 */

import { loadManifest, resolveLevelUrl, resolveSupertile, type Manifest } from '../manifest.js';
import { LRUCache } from '../lru.js';
import { FpackFile, httpRangeFetch, type RangeFetcher } from './fpack-file.js';
import { tileBlobKey, fingerprintManifest, type BlobStore } from './blob-store.js';
import { openDefaultBlobStore } from './idb-blob-store.js';
import { type WorkerLike, DEFAULT_CACHE_SIZE } from './worker-protocol.js';
import { inlineDecoder, WorkerPoolDecoder, type DecodeExecutor } from './decode-executor.js';
import { trackDiagOp } from '../diagnostics.js';
import { defaultFetchScheduler, type FetchScheduler, type FetchTicket } from './fetch-scheduler.js';

/** One in-flight tile load, shared by every caller that asked for the tile. */
interface TileJob {
  promise: Promise<Float32Array>;
  /** Cancels the job itself — only effective before its network fetch starts. */
  controller: AbortController;
  /** Callers still interested (a caller without a signal never leaves). */
  waiters: number;
  /** True once the tile's bytes are being fetched; from then on it always finishes. */
  networkStarted: boolean;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Whether `e` is an abort (from `AbortSignal`/`fetch` cancellation). Both throw a
 * `DOMException` named `'AbortError'`; we match by name to stay cross-environment.
 */
export function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

export interface TileEngineOptions {
  /** fetch implementation for the manifest JSON (default: global fetch). */
  fetchImpl?: typeof fetch;
  /** range fetcher for the fpack files (default: httpRangeFetch). */
  rangeFetch?: RangeFetcher;
  /** decoded-tile (RAM) LRU capacity (default 256). */
  cacheSize?: number;
  /**
   * Persistent compressed-tile cache (the "disk" tier). `undefined` (default):
   * use IndexedDB when available, otherwise none. `null`: disable it. Inject a
   * custom implementation for tests or advanced hosts.
   */
  blobStore?: BlobStore | null;
  /**
   * Namespace for the disk cache, isolating this pyramid's tiles. Defaults to a
   * fingerprint of the manifest (see `fingerprintManifest`).
   */
  fingerprint?: string;
  /**
   * Where the CPU-bound decode runs. Defaults to `inlineDecoder` (the calling
   * thread). `TilePyramid` injects a `WorkerPoolDecoder` to parallelize decode
   * across workers while metadata/fetch/cache stay on the main thread.
   */
  decoder?: DecodeExecutor;
  /**
   * The queue + concurrency cap in front of tile fetches. Defaults to one
   * page-wide scheduler shared by every engine (the cap is a budget against the
   * tile host, so it should span all bands). Inject a `FetchScheduler` to change
   * the cap/timeout or to isolate an engine (tests).
   */
  fetchScheduler?: FetchScheduler;
}

export class TileEngine {
  private readonly manifestUrl: string;
  private readonly manifest: Manifest;
  private readonly rangeFetch: RangeFetcher;
  /** One open `FpackFile` per supertile, keyed by its resolved URL. */
  private readonly files = new Map<string, Promise<FpackFile>>();
  private readonly cache: LRUCache<string, Float32Array>;
  private readonly inflight = new Map<string, TileJob>();
  /** Queue + concurrency cap in front of the network (page-wide by default). */
  private readonly scheduler: FetchScheduler;
  /** Persistent compressed-tile (disk) tier, or null when disabled/unavailable. */
  private readonly blobStore: BlobStore | null;
  /** Disk-cache namespace for this pyramid. */
  private readonly fingerprint: string;
  /** Where decode runs (inline on this thread, or a worker pool). */
  private readonly decoder: DecodeExecutor;
  /** Short band tag (the manifest's directory name) for diagnostics labels. */
  private readonly tag: string;

  private constructor(
    manifestUrl: string,
    manifest: Manifest,
    rangeFetch: RangeFetcher,
    cacheSize: number,
    blobStore: BlobStore | null,
    fingerprint: string,
    decoder: DecodeExecutor,
    scheduler: FetchScheduler,
  ) {
    this.manifestUrl = manifestUrl;
    this.manifest = manifest;
    this.rangeFetch = rangeFetch;
    this.cache = new LRUCache<string, Float32Array>(cacheSize);
    this.blobStore = blobStore;
    this.fingerprint = fingerprint;
    this.decoder = decoder;
    this.scheduler = scheduler;
    this.tag = manifestUrl.split('?')[0]!.split('/').slice(-2, -1)[0] ?? '';
  }

  static async load(manifestUrl: string, options: TileEngineOptions = {}): Promise<TileEngine> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const manifest = await trackDiagOp('manifest', manifestUrl, loadManifest(manifestUrl, fetchImpl));
    const fingerprint = options.fingerprint ?? fingerprintManifest(manifest);
    // undefined → construct the default (IndexedDB if available, else null);
    // an explicit value (including null to disable) is used as given.
    const blobStore =
      options.blobStore === undefined ? await openDefaultBlobStore() : options.blobStore;
    return new TileEngine(
      manifestUrl,
      manifest,
      options.rangeFetch ?? httpRangeFetch,
      options.cacheSize ?? DEFAULT_CACHE_SIZE,
      blobStore,
      fingerprint,
      options.decoder ?? inlineDecoder,
      options.fetchScheduler ?? defaultFetchScheduler,
    );
  }

  getManifest(): Manifest {
    return this.manifest;
  }

  /**
   * Whether a supertile of level `z` covers global tile (tileX, tileY) — pure, no
   * IO. False for an out-of-grid tile AND for an in-grid tile that no supertile
   * paves (a gap: a band built on a shared grid it only partly covers, or a
   * survey's irregular corner, ships no all-NaN supertile there). Callers use it
   * to skip requesting a tile that will never resolve, instead of fetching it and
   * handling the `getTile` rejection every frame.
   */
  hasTile(level: number, tileX: number, tileY: number): boolean {
    const lvl = this.manifest.levels.find((l) => l.z === level);
    if (lvl === undefined) return false;
    return resolveSupertile(lvl, tileX, tileY) !== undefined;
  }

  /**
   * Resolve a global tile to the supertile file that holds it plus its
   * supertile-local coordinates, opening (and memoizing) that `FpackFile`. For a
   * v1 / single-supertile level this is the whole level file and local == global.
   */
  private async fileForTile(
    level: number,
    tileX: number,
    tileY: number,
  ): Promise<{ file: FpackFile; localX: number; localY: number }> {
    const lvl = this.manifest.levels.find((l) => l.z === level);
    if (lvl === undefined) {
      throw new Error(`TileEngine: no level z=${level} in manifest`);
    }
    const match = resolveSupertile(lvl, tileX, tileY);
    if (match === undefined) {
      throw new Error(
        `TileEngine: tile (${tileX}, ${tileY}) is out of range — no supertile of level z=${level} covers it`,
      );
    }
    const url = resolveLevelUrl(this.manifestUrl, match.supertile.filename);
    let opened = this.files.get(url);
    if (opened === undefined) {
      opened = trackDiagOp('file-open', url.split('/').slice(-2).join('/'), FpackFile.open(url, this.rangeFetch));
      this.files.set(url, opened);
      // If opening fails, drop the cached rejected promise so a retry can re-open.
      opened.catch(() => this.files.delete(url));
    }
    const file = await opened;
    return { file, localX: match.localX, localY: match.localY };
  }

  /**
   * Load a tile (RAM cache → disk tier → network), de-duplicating concurrent
   * requests for the same tile onto one shared job.
   *
   * `signal` cancels THIS caller only: its promise rejects with the abort reason
   * at once, whatever the job is doing. The shared job itself is cancelled only
   * when every caller has aborted AND its network fetch has not started — i.e.
   * while it is still waiting in the fetch queue, where dropping it costs
   * nothing. A fetch already on the wire always finishes, decodes, and lands in
   * the caches (tiles are small; resetting the stream saves little and a flood
   * of resets gets the client throttled by the CDN — see `fetch-scheduler.ts`),
   * so a pan-back finds the tile ready. A caller that joins a job never inherits
   * another caller's cancellation.
   */
  getTile(
    level: number,
    tileX: number,
    tileY: number,
    signal?: AbortSignal,
  ): Promise<Float32Array> {
    const key = `${level}/${tileX}/${tileY}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return Promise.resolve(cached); // instant; signal moot
    if (signal?.aborted) return Promise.reject(abortReason(signal));

    let job = this.inflight.get(key);
    if (job === undefined) {
      const created: TileJob = {
        controller: new AbortController(),
        waiters: 0,
        networkStarted: false,
        promise: undefined as unknown as Promise<Float32Array>,
      };
      // Take the place in the fetch queue NOW (synchronously), so every tile the
      // renderer requests in one frame shares a batch in its centre-out order.
      const ticket = this.scheduler.ticket();
      const label = `${this.tag}:${key}`;
      created.promise = this.loadTile(created, key, label, level, tileX, tileY, ticket);
      // The whole-tile op: while it is pending the de-dup map pins this key, so a
      // hang in any stage surfaces here as a long-lived `tile` op.
      trackDiagOp('tile', label, created.promise)
        .finally(() => {
          if (this.inflight.get(key) === created) this.inflight.delete(key);
        })
        .catch(() => undefined);
      this.inflight.set(key, created);
      job = created;
    }

    const shared = job;
    shared.waiters++;
    if (signal === undefined) return shared.promise; // a permanent waiter
    return new Promise<Float32Array>((resolve, reject) => {
      const onAbort = (): void => {
        shared.waiters--;
        // Last interested caller gone and nothing on the wire yet: drop the job
        // (out of the fetch queue) and forget it immediately, so a later request
        // starts fresh instead of joining a doomed promise.
        if (shared.waiters === 0 && !shared.networkStarted) {
          if (this.inflight.get(key) === shared) this.inflight.delete(key);
          shared.controller.abort(abortReason(signal));
        }
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      shared.promise.then(
        (tile) => {
          signal.removeEventListener('abort', onAbort);
          resolve(tile);
        },
        (e: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  }

  /** The shared load job behind `getTile` (one per in-flight tile key). */
  private async loadTile(
    job: TileJob,
    key: string,
    label: string,
    level: number,
    tileX: number,
    tileY: number,
    ticket: FetchTicket,
  ): Promise<Float32Array> {
    const signal = job.controller.signal;
    // Resolve which supertile holds this global tile and its file-local coords;
    // every fpack read below is in the supertile's own grid.
    const { file, localX, localY } = await this.fileForTile(level, tileX, tileY);
    // Decode params come from the (cached) tile index; the compressed bytes come
    // from the disk tier when present, else the network. One decode path, fed by
    // {disk | network} — bit-identical either way.
    const params = await trackDiagOp('tile-index', label, file.tileDecodeParams(localX, localY));
    const { bytes, fromNetwork } = await this.compressedBytes(
      job, file, level, tileX, tileY, localX, localY, label, ticket,
    );
    // Abandoned while reading the disk tier? Don't spend a decode-pool slot on it.
    // Bytes that cost a network round trip are always decoded + cached instead.
    if (!fromNetwork) signal.throwIfAborted();
    const tile = await trackDiagOp('decode', label, this.decoder.decode(bytes, params));
    this.cache.set(key, tile);
    return tile;
  }

  /**
   * The decoded tile if it is CURRENTLY RAM-resident, else `undefined` — a
   * synchronous, fetch-free, recency-preserving read. Unlike `getTile`, this
   * never touches the network/disk/decoder and never bumps the LRU (it uses
   * `cache.peek`), so it is safe to call at pointer-move frequency for a live
   * cursor value readout or a region peek. A miss means "not decoded yet", not
   * "absent" — call `getTile` to load it. The returned array is the cache's own
   * instance (same as `getTile`): read, don't mutate.
   */
  peekTile(level: number, tileX: number, tileY: number): Float32Array | undefined {
    return this.cache.peek(`${level}/${tileX}/${tileY}`);
  }

  /**
   * The tile's compressed bytes, served from the disk tier when it holds them and
   * written through on a miss. Disk get/put failures degrade to a plain network
   * fetch so a flaky/disabled store never breaks tile loading.
   */
  private async compressedBytes(
    job: TileJob,
    file: FpackFile,
    level: number,
    tileX: number,
    tileY: number,
    localX: number,
    localY: number,
    label: string,
    ticket: FetchTicket,
  ): Promise<{ bytes: Uint8Array; fromNetwork: boolean }> {
    // The network leg goes through the fetch scheduler: it waits for a slot
    // (droppable for free while waiting, via the job's signal), then runs to
    // completion under the scheduler's own timeout signal.
    const net = (): Promise<Uint8Array> =>
      this.scheduler.run(ticket, job.controller.signal, label, (fetchSignal) => {
        job.networkStarted = true;
        return trackDiagOp('net-fetch', label, file.fetchCompressedTile(localX, localY, fetchSignal));
      });
    // The blob-cache key is the GLOBAL (level, x, y) so it is stable across
    // supertile layouts; the fetch is in the file's LOCAL coords.
    if (this.blobStore === null) return { bytes: await net(), fromNetwork: true };
    const blobKey = tileBlobKey(this.fingerprint, level, tileX, tileY);
    try {
      const hit = await trackDiagOp('disk-get', label, this.blobStore.get(blobKey));
      if (hit !== undefined) return { bytes: hit, fromNetwork: false };
    } catch {
      // disk read failed — fall through to the network
    }
    const fetched = await net();
    // Fire-and-forget write-through; never let a cache write fail a tile load.
    trackDiagOp('disk-put', label, this.blobStore.put(blobKey, fetched)).catch(() => undefined);
    return { bytes: fetched, fromNetwork: true };
  }

  /**
   * Speculatively warm a level's file + tile index without fetching or decoding a
   * tile — open the supertile that holds `(level, tileX, tileY)` and parse its
   * BINTABLE row table, both memoized. Used to hide the per-level first-touch
   * latency (file open + index parse) behind idle time, so a later `getTile` at
   * that level pays only the tile-bytes round trip. Best-effort: any error
   * (network blip, out-of-range tile) is swallowed and re-thrown to the caller is
   * avoided — `getTile` will re-open on demand, since `fileForTile` drops a failed
   * open from its memo. One warmed tile loads the whole level index for its
   * supertile.
   */
  async prefetchTileIndex(level: number, tileX: number, tileY: number): Promise<void> {
    try {
      const { file } = await this.fileForTile(level, tileX, tileY);
      await file.loadTileIndex();
    } catch {
      // Speculative: a failed warm-up costs nothing; the real getTile retries.
    }
  }

  /** Number of cached tiles (diagnostics/tests). */
  get cacheSize(): number {
    return this.cache.size;
  }

  /** Release the disk-cache connection and the decoder (worker pool), if any. */
  close(): void {
    this.blobStore?.close?.();
    this.decoder.close();
  }
}

/** Decode worker-pool size when not given: `min(4, hardwareConcurrency − 1)`. */
function defaultPoolSize(): number {
  const hc =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 4;
  return Math.max(1, Math.min(4, hc - 1));
}

export interface TilePyramidOptions extends TileEngineOptions {
  /**
   * Use a decode worker pool. Default: yes when `Worker` is available (or a
   * `workerFactory` is given) and no custom fetchers are injected. Decode is the
   * only thing offloaded — fetch and the caches stay on the main thread — but the
   * default still skips the pool when fetchers are injected so the demo/tests keep
   * their single-threaded, byte-observable path unless they opt in with `true`.
   */
  useWorker?: boolean;
  /** Factory for one decode worker (default: a module Web Worker). For tests. */
  workerFactory?: () => WorkerLike;
  /** Decode worker-pool size (default: `min(4, hardwareConcurrency − 1)`). */
  poolSize?: number;
}

/**
 * Build the decode worker pool `TilePyramid.load` would use for `options`, or
 * `null` when pooling does not apply (no Worker support, or fetchers were
 * injected without an explicit `useWorker: true` — the byte-observable test
 * path). Extracted so `loadViewerSource` can apply the exact same policy ONCE
 * and share a single pool across every band's engine, instead of each band
 * paying its own pool of workers (an RGB view used to spawn 3 × poolSize).
 */
export function createPoolDecoder(options: TilePyramidOptions): WorkerPoolDecoder | null {
  const canPool = options.workerFactory !== undefined || typeof Worker !== 'undefined';
  const injectedFetchers = options.rangeFetch !== undefined || options.fetchImpl !== undefined;
  const usePool = (options.useWorker ?? (canPool && !injectedFetchers)) && canPool;
  if (!usePool) return null;
  const factory =
    options.workerFactory ??
    ((): WorkerLike =>
      new Worker(new URL('../worker.js', import.meta.url), { type: 'module' }) as WorkerLike);
  return new WorkerPoolDecoder(options.poolSize ?? defaultPoolSize(), factory);
}

/**
 * Public façade over a `TileEngine` (plan P4, "Shape B"). The engine — manifest,
 * file metadata, fetch, RAM + disk caches, de-dup — always runs on the main
 * thread; the only difference between modes is the engine's decode executor:
 * inline (single-threaded) or a `WorkerPoolDecoder` that parallelizes decode
 * across stateless workers. So this class is a thin wrapper; the previous
 * worker-side engine + main-side request bookkeeping collapse into the engine.
 */
export class TilePyramid {
  private readonly engine: TileEngine;
  private destroyed = false;

  private constructor(engine: TileEngine) {
    this.engine = engine;
  }

  static async load(manifestUrl: string, options: TilePyramidOptions = {}): Promise<TilePyramid> {
    // An explicitly injected decode executor wins — no pool is created here.
    // The engine closes the injected executor on destroy (single-owner
    // semantics, same as it always has); a caller sharing one executor across
    // pyramids hands each a release facade instead (see `loadViewerSource`).
    if (options.decoder !== undefined) {
      const engine = await TileEngine.load(manifestUrl, options);
      return new TilePyramid(engine);
    }

    const pool = createPoolDecoder(options);
    if (pool === null) {
      const engine = await TileEngine.load(manifestUrl, options);
      return new TilePyramid(engine);
    }
    try {
      const engine = await TileEngine.load(manifestUrl, { ...options, decoder: pool });
      return new TilePyramid(engine);
    } catch (e) {
      // load() never returns the pyramid on failure, so the caller can't call
      // destroy(); tear the pool's workers down here to avoid leaking threads.
      pool.close();
      throw e;
    }
  }

  getManifest(): Manifest {
    return this.engine.getManifest();
  }

  /** Whether a supertile of level `z` covers (tileX, tileY); see `TileEngine.hasTile`. */
  hasTile(level: number, tileX: number, tileY: number): boolean {
    if (this.destroyed) return false;
    return this.engine.hasTile(level, tileX, tileY);
  }

  async getTile(
    level: number,
    tileX: number,
    tileY: number,
    signal?: AbortSignal,
  ): Promise<Float32Array> {
    if (this.destroyed) throw new Error('TilePyramid: getTile called after destroy()');
    return this.engine.getTile(level, tileX, tileY, signal);
  }

  /**
   * The decoded tile if RAM-resident, else `undefined` — synchronous, fetch-free,
   * non-LRU-bumping. The cheap read path for a live cursor value readout (the tile
   * the renderer just drew is resident, so the peek is an instant hit). See
   * `TileEngine.peekTile`. Returns `undefined` after `destroy()`.
   */
  peekTile(level: number, tileX: number, tileY: number): Float32Array | undefined {
    if (this.destroyed) return undefined;
    return this.engine.peekTile(level, tileX, tileY);
  }

  /**
   * Speculatively warm a level's file + tile index (no tile fetch/decode), so a
   * later `getTile` at that level pays only the tile-bytes round trip rather than
   * the file-open + index-parse round trips on top. Best-effort and silent; a no-op
   * after `destroy()`. See `TileEngine.prefetchTileIndex`.
   */
  async prefetchTileIndex(level: number, tileX: number, tileY: number): Promise<void> {
    if (this.destroyed) return;
    return this.engine.prefetchTileIndex(level, tileX, tileY);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.engine.close(); // closes the disk cache + the decode worker pool
  }
}
