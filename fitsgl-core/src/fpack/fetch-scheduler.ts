/**
 * Tile-fetch scheduler: a priority queue with a concurrency cap in front of the
 * network.
 *
 * Why it exists. The renderer asks for every visible tile of every band the
 * moment the view changes and cancels whatever it no longer wants. Sent straight
 * to the network, fast navigation becomes thousands of requests that are opened
 * and immediately reset — ~15k cancelled out of ~20k issued in three minutes of
 * scripted pan/zoom against a Cloudflare-fronted bucket, after which the CDN
 * started failing HTTP/2 streams and then refused the client outright (a
 * request/reset flood is indistinguishable from an HTTP/2 rapid-reset attack).
 *
 * What it does instead:
 *  - At most `maxConcurrent` tile fetches are on the network at once; the rest
 *    wait here.
 *  - Cancelling a WAITING fetch is free: it is dropped from the queue and never
 *    reaches the network (no request, so no reset).
 *  - A fetch that has STARTED is never cancelled by the caller. Tiles are small,
 *    so it finishes quickly and the caller caches the result — a pan-back finds
 *    it already there. Only the scheduler's own timeout can abort it, so a
 *    stalled connection cannot pin a slot forever.
 *  - Waiting fetches are served newest request batch first (the current view
 *    beats a view the user already left), and in request order within a batch
 *    (the renderer requests centre-out, visible before prefetch).
 */

import { beginDiagOp, registerDiagGauge } from '../diagnostics.js';

/**
 * Default cap on simultaneous tile fetches (shared by every band on the page).
 *
 * Measured against a Cloudflare-fronted R2 bucket (headless Firefox, a zoom from
 * fit to 1:1 on a 7-band composite = 336 tiles to fill): ~3.2 s at 16, ~1.9 s at
 * 32, ~1.4 s at 64, ~1.1 s at 100. Cloudflare allows 100 concurrent HTTP/2
 * streams per connection, so 100 is effectively "uncapped"; 64 keeps most of
 * that speed while bounding how many already-stale fetches can be in flight.
 * The cap is about throughput only — the queue (not the cap) is what removes
 * the request resets.
 */
export const DEFAULT_MAX_CONCURRENT_FETCHES = 64;
/** Default per-fetch timeout. A healthy tile fetch takes well under a second. */
export const DEFAULT_FETCH_TIMEOUT_MS = 20_000;

/** A request's place in line, taken synchronously when the tile is asked for. */
export interface FetchTicket {
  /** Requests made in the same synchronous burst (one render frame) share a batch. */
  batch: number;
  /** Global request order; lower = asked for earlier. */
  seq: number;
}

interface Waiting {
  ticket: FetchTicket;
  start: () => void;
  cancel: (reason: unknown) => void;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

export class FetchScheduler {
  private readonly waiting: Waiting[] = [];
  private active = 0;
  private batch = 0;
  private batchOpen = false;
  private seq = 0;
  // Lifetime counters (diagnostics).
  private started = 0;
  private droppedWhileQueued = 0;
  private timedOut = 0;

  /** Current cap on simultaneous fetches; change it with `setMaxConcurrent`. */
  maxConcurrent: number;

  constructor(
    maxConcurrent: number = DEFAULT_MAX_CONCURRENT_FETCHES,
    readonly timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
  ) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    registerDiagGauge('fetch-scheduler', () => ({
      maxConcurrent: this.maxConcurrent,
      active: this.active,
      queued: this.waiting.length,
      started: this.started,
      droppedWhileQueued: this.droppedWhileQueued,
      timedOut: this.timedOut,
    }));
  }

  /** Change the concurrency cap at runtime (takes effect immediately). */
  setMaxConcurrent(n: number): void {
    if (!Number.isFinite(n)) return;
    this.maxConcurrent = Math.max(1, Math.floor(n));
    this.pump();
  }

  /**
   * Take a place in line. Call synchronously when the tile is requested (not
   * later, after awaiting metadata), so every request of one frame shares a
   * batch and keeps the renderer's centre-out order.
   */
  ticket(): FetchTicket {
    if (!this.batchOpen) {
      this.batch++;
      this.batchOpen = true;
      // Close the batch once the current synchronous burst has finished.
      queueMicrotask(() => {
        this.batchOpen = false;
      });
    }
    return { batch: this.batch, seq: this.seq++ };
  }

  /**
   * Run `task` when a slot is free. `signal` cancels the request only while it
   * is still waiting (rejecting with the abort reason); once `task` has started
   * it runs to completion or to the scheduler's timeout. `task` receives the
   * scheduler's own signal — pass it to `fetch` so the timeout can abort it.
   */
  run<T>(
    ticket: FetchTicket,
    signal: AbortSignal | undefined,
    label: string,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise<T>((resolve, reject) => {
      const endQueued = beginDiagOp('fetch-queue', label);
      let onAbort: (() => void) | null = null;
      const entry: Waiting = {
        ticket,
        start: (): void => {
          if (onAbort !== null) signal?.removeEventListener('abort', onAbort);
          endQueued('ok');
          this.execute(task).then(resolve, reject);
        },
        cancel: (reason: unknown): void => {
          endQueued('abort');
          reject(reason);
        },
      };
      if (signal !== undefined) {
        onAbort = (): void => {
          const i = this.waiting.indexOf(entry);
          if (i === -1) return; // already started — runs to completion
          this.waiting.splice(i, 1);
          this.droppedWhileQueued++;
          entry.cancel(abortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiting.push(entry);
      this.pump();
    });
  }

  private async execute<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.started++;
    const controller = new AbortController();
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, this.timeoutMs);
    // Never keep a Node process (tests) alive for a pending fetch timeout.
    (timer as { unref?: () => void }).unref?.();
    try {
      return await task(controller.signal);
    } catch (e) {
      if (expired) {
        this.timedOut++;
        throw new Error(`tile fetch timed out after ${this.timeoutMs} ms`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
      this.active--;
      this.pump();
    }
  }

  /** Start waiting fetches while slots are free: newest batch, then oldest seq. */
  private pump(): void {
    while (this.active < this.maxConcurrent && this.waiting.length > 0) {
      let best = 0;
      for (let i = 1; i < this.waiting.length; i++) {
        const a = this.waiting[i]!.ticket;
        const b = this.waiting[best]!.ticket;
        if (a.batch > b.batch || (a.batch === b.batch && a.seq < b.seq)) best = i;
      }
      const [entry] = this.waiting.splice(best, 1);
      this.active++;
      entry!.start();
    }
  }
}

/**
 * The page-wide scheduler every `TileEngine` uses unless one is injected. One
 * shared instance on purpose: the cap is a budget against the tile HOST, so it
 * must cover all bands (a 7-band composite is 7 engines) and all viewers.
 */
export const defaultFetchScheduler = new FetchScheduler();
