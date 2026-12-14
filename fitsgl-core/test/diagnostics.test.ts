import { beforeEach, describe, expect, it } from 'vitest';
import {
  beginDiagOp,
  diagnosticsSnapshot,
  noteDiagEvent,
  registerDiagGauge,
  resetDiagnostics,
  trackDiagOp,
} from '../src/diagnostics.js';

describe('diagnostics', () => {
  beforeEach(() => resetDiagnostics());

  it('reports a never-settling op as pending, then stalled', async () => {
    void trackDiagOp('decode', 'f158:3/1/2', new Promise<void>(() => {}));
    await new Promise((r) => setTimeout(r, 15));
    const snap = diagnosticsSnapshot(5);
    expect(snap.pendingTotal).toBe(1);
    expect(snap.stages.decode).toMatchObject({ started: 1, ok: 0, pending: 1 });
    expect(snap.stalled.map((o) => o.label)).toEqual(['f158:3/1/2']);
    expect(snap.stages.decode!.oldestPendingMs).toBeGreaterThanOrEqual(5);
    // With a generous threshold the same op is pending but not stalled.
    expect(diagnosticsSnapshot(60_000).stalled).toEqual([]);
  });

  it('classifies ok / abort / error and logs only errors as events', async () => {
    await trackDiagOp('fetch', 'a', Promise.resolve(1));
    const abort = Object.assign(new Error('gone'), { name: 'AbortError' });
    await trackDiagOp('fetch', 'b', Promise.reject(abort)).catch(() => undefined);
    await trackDiagOp('fetch', 'c', Promise.reject(new Error('boom'))).catch(() => undefined);
    const snap = diagnosticsSnapshot();
    expect(snap.stages.fetch).toMatchObject({ started: 3, ok: 1, aborted: 1, failed: 1, pending: 0 });
    expect(snap.events).toHaveLength(1);
    expect(snap.events[0]).toMatchObject({ kind: 'fetch-error' });
    expect(snap.events[0]!.detail).toContain('boom');
  });

  it('passes the tracked promise through unchanged', async () => {
    await expect(trackDiagOp('s', 'l', Promise.resolve(42))).resolves.toBe(42);
    await expect(trackDiagOp('s', 'l', Promise.reject(new Error('x')))).rejects.toThrow('x');
  });

  it('ends an op only once', () => {
    const end = beginDiagOp('s', 'l');
    end('ok');
    end('error', 'late');
    expect(diagnosticsSnapshot().stages.s).toMatchObject({ ok: 1, failed: 0, pending: 0 });
  });

  it('pulls gauges at snapshot time, survives a throwing gauge, and unregisters', () => {
    let n = 0;
    const off = registerDiagGauge('thing', () => ({ n: ++n }));
    registerDiagGauge('bad', () => {
      throw new Error('nope');
    });
    const values = Object.values(diagnosticsSnapshot().gauges);
    expect(values).toContainEqual({ n: 1 });
    expect(values.some((v) => typeof v === 'string' && v.includes('nope'))).toBe(true);
    off();
    expect(Object.values(diagnosticsSnapshot().gauges)).not.toContainEqual({ n: 2 });
  });

  it('bounds the event ring', () => {
    for (let i = 0; i < 500; i++) noteDiagEvent('k', String(i));
    const { events } = diagnosticsSnapshot();
    expect(events).toHaveLength(300);
    expect(events[events.length - 1]!.detail).toBe('499');
  });
});
