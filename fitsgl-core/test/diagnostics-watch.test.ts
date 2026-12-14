import { beforeEach, describe, expect, it } from 'vitest';
import {
  diagnosticsSnapshot,
  registerDiagGauge,
  resetDiagnostics,
  trackDiagOp,
} from '../src/diagnostics.js';
import { stallReason, tileLoadProgress } from '../src/diagnostics-watch.js';

const band = (resident: number, loading: number, orphan = 0, absent = 0) => ({ resident, loading, orphan, absent });
function viewer(over: Record<string, unknown>): () => unknown {
  return () => ({
    msSinceLastFrame: 50,
    renderScheduled: false,
    contextLost: false,
    destroyed: false,
    visiblePerBand: [band(4, 0)],
    ...over,
  });
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('tileLoadProgress', () => {
  beforeEach(() => resetDiagnostics());

  it('is null with no viewer mounted', () => {
    expect(tileLoadProgress(diagnosticsSnapshot())).toBeNull();
  });

  it('sums bands, ignoring permanently-absent tiles', () => {
    registerDiagGauge('viewer', viewer({ visiblePerBand: [band(3, 1), band(2, 1, 1, 5)] }));
    expect(tileLoadProgress(diagnosticsSnapshot())).toEqual({
      loaded: 5,
      needed: 8,
      fraction: 5 / 8,
      loading: true,
    });
  });

  it('reports a complete (or empty) view as done', () => {
    registerDiagGauge('viewer', viewer({ visiblePerBand: [band(0, 0, 0, 9)] }));
    expect(tileLoadProgress(diagnosticsSnapshot())).toMatchObject({ fraction: 1, loading: false });
  });

  it('ignores a destroyed viewer', () => {
    registerDiagGauge('viewer', viewer({ destroyed: true }));
    expect(tileLoadProgress(diagnosticsSnapshot())).toBeNull();
  });
});

describe('stallReason', () => {
  beforeEach(() => resetDiagnostics());

  it('is null for a healthy pipeline', () => {
    registerDiagGauge('viewer', viewer({}));
    expect(stallReason(diagnosticsSnapshot())).toBeNull();
  });

  it('names the specific stage of a long-pending op, not the tile wrapper', async () => {
    void trackDiagOp('tile', 'f158:0/1/1', new Promise(() => {}));
    void trackDiagOp('decode', 'f158:0/1/1', new Promise(() => {}));
    await sleep(15);
    const reason = stallReason(diagnosticsSnapshot(5));
    expect(reason).toContain('decode×1');
    expect(reason).not.toContain('tile×');
  });

  it('is not a stall while other operations keep completing', async () => {
    void trackDiagOp('tile', 'slow', new Promise(() => {}));
    await sleep(15);
    const snap = diagnosticsSnapshot(5);
    expect(stallReason(snap, 1)).toBeNull(); // something finished 1 ms ago
    expect(stallReason(snap, 6)).toContain('tile×1'); // nothing for longer than the threshold
  });

  it('does not treat background stages as a stall', async () => {
    void trackDiagOp('storage-persist', 'persist', new Promise(() => {}));
    void trackDiagOp('disk-put', 'x', new Promise(() => {}));
    await sleep(15);
    expect(stallReason(diagnosticsSnapshot(5))).toBeNull();
  });

  it('flags missing tiles that nothing is loading once the render loop is idle', () => {
    registerDiagGauge('viewer', viewer({ msSinceLastFrame: 20_000, visiblePerBand: [band(3, 0, 2)] }));
    expect(stallReason(diagnosticsSnapshot())).toContain('2 visible tile(s) missing');
    resetDiagnostics();
    // …but not while a frame is scheduled (it will request them).
    registerDiagGauge('viewer', viewer({ msSinceLastFrame: 20_000, renderScheduled: true, visiblePerBand: [band(3, 0, 2)] }));
    expect(stallReason(diagnosticsSnapshot())).toBeNull();
  });

  it('flags a lost WebGL context', () => {
    registerDiagGauge('viewer', viewer({ contextLost: true }));
    expect(stallReason(diagnosticsSnapshot())).toContain('WebGL context lost');
  });
});
