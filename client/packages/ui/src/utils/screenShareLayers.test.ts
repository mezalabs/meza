import { describe, expect, it } from 'vitest';
import {
  initialLayerState,
  LAYERS,
  type LayerContext,
  type LayerInterval,
  type LayerState,
  scalesFor,
  stepLayers,
} from './screenShareLayers.ts';

const ctx: LayerContext = {
  mayScale: true,
  targetFps: 30,
  topKbps: 5_000,
  fallbackKbps: 1_250,
};
const capture = { seconds: 0.5, captureHeight: 1080, captureWidth: 1920 };

/** A fast machine on a fast line. */
const good: LayerInterval = {
  ...capture,
  captureFps: 30,
  encodedFps: 30,
  avgEncodeMs: 9,
  targetKbps: 5_000,
  availableKbps: 9_000,
};
/** Measured with the encoder on two cores. */
const noCpu: LayerInterval = {
  ...good,
  encodedFps: 8,
  avgEncodeMs: 120,
  availableKbps: 5_900,
};
const noUpload: LayerInterval = {
  ...good,
  targetKbps: 1_200,
  availableKbps: 1_900,
};

function run(
  i: LayerInterval,
  seconds: number,
  state: LayerState = initialLayerState(),
  context: LayerContext = ctx,
): LayerState {
  for (let t = 0; t < seconds; t += i.seconds) {
    state = stepLayers(state, i, context);
  }
  return state;
}

describe('scalesFor', () => {
  it('never goes below 540 lines', () => {
    expect(scalesFor(1080)).toEqual([1, 1.5, 2]);
    expect(scalesFor(2160)).toEqual([1, 1.5, 2, 3, 4]);
    expect(scalesFor(720)).toEqual([1]);
    expect(scalesFor(undefined)).toEqual([1]);
  });
});

describe('resolution', () => {
  it('keeps full size while there is CPU and bitrate', () => {
    expect(run(good, 60).scale).toBe(1);
  });

  it('steps down within a second when the encoder is out of CPU', () => {
    expect(run(noCpu, 1).scale).toBe(1.5);
    expect(run(noCpu, 2).scale).toBe(2);
    expect(run(noCpu, 60).scale).toBe(2);
  });

  it('goes straight to a size the bitrate is enough for', () => {
    expect(run(noUpload, 1).scale).toBe(2);
    expect(run({ ...noUpload, targetKbps: 2_000 }, 1).scale).toBe(1.5);
    // 4 Mbps upload: tight, but enough for 1080p30.
    expect(run({ ...noUpload, targetKbps: 3_200 }, 60).scale).toBe(1);
  });

  it('never scales for sharpness', () => {
    const sharp = { ...ctx, mayScale: false };
    for (const i of [noCpu, noUpload]) {
      expect(run(i, 60, undefined, sharp).scale).toBe(1);
    }
  });

  it('acts at once on what was seen while sharp', () => {
    const sharp = { ...ctx, mayScale: false };
    for (const i of [noCpu, noUpload]) {
      const before = run(i, 2, undefined, sharp);
      expect(stepLayers(before, i, ctx).scale).toBeGreaterThan(1);
    }
  });

  it('restores full size on the way back to sharpness', () => {
    const scaled = run(noUpload, 2);
    expect(stepLayers(scaled, good, { ...ctx, mayScale: false }).scale).toBe(1);
  });

  it('leaves a slow but keeping-up encoder alone', () => {
    // Hardware encoders are pipelined: 40 ms per frame, none missed.
    expect(run({ ...good, avgEncodeMs: 40 }, 60).scale).toBe(1);
  });

  it('comes back up step by step once the upload recovers', () => {
    let state = run(noUpload, 2);
    expect(state.scale).toBe(2);
    state = run(good, 7, state);
    expect(state.scale).toBe(1.5);
    expect(run(good, 7, state).scale).toBe(1);
  });

  it('waits longer each time after running out of CPU', () => {
    let state = run(noCpu, 1);
    expect(run(good, 50, state).scale).toBe(1.5);
    state = run(good, 70, state);
    expect(state.scale).toBe(1);
    state = run(noCpu, 1, { ...state, fallback: false });
    expect(state.scale).toBe(1.5);
    expect(run(good, 100, state).scale).toBe(1.5);
    expect(run(good, 130, state).scale).toBe(1);
  });

  it('changes size rarely when the machine is on the edge', () => {
    // Fine at 720p, too slow at 1080p, for 20 minutes.
    let state = initialLayerState();
    let changes = 0;
    for (let t = 0; t < 1_200; t += 0.5) {
      const next = stepLayers(state, state.scale === 1 ? noCpu : good, ctx);
      if (next.scale !== state.scale) changes++;
      state = next;
    }
    expect(changes).toBeLessThanOrEqual(9);
  });
});

describe('fallback layer', () => {
  it('starts off and comes on when CPU and upload have room', () => {
    expect(initialLayerState().fallback).toBe(false);
    expect(run(good, 1).fallback).toBe(false);
    expect(run(good, 2).fallback).toBe(true);
  });

  it('also when sharp', () => {
    expect(run(good, 2, undefined, { ...ctx, mayScale: false }).fallback).toBe(
      true,
    );
  });

  it('never takes upload or CPU the share needs', () => {
    expect(run(noUpload, 60).fallback).toBe(false);
    expect(run(noCpu, 60).fallback).toBe(false);
    expect(run({ ...good, availableKbps: 5_500 }, 60).fallback).toBe(false);
    expect(run({ ...good, avgEncodeMs: 25 }, 60).fallback).toBe(false);
  });

  it('goes before any resolution does', () => {
    const on = run(good, 5);
    const after = run(noCpu, 1, on);
    expect(after).toMatchObject({ fallback: false, scale: 1 });
    expect(run(noCpu, 1, after).scale).toBe(1.5);
    expect(run(good, 30, after).fallback).toBe(false);
  });

  it('goes when the upload drops', () => {
    expect(run(noUpload, 1, run(good, 5)).fallback).toBe(false);
  });

  it('runs beside a 720p share but not a 540p one', () => {
    const at = (scale: number) => ({
      ...initialLayerState(),
      scale,
      scaleHoldUntilMs: LAYERS.cpuHoldCapMs,
    });
    expect(run(good, 3, at(1.5)).fallback).toBe(true);
    expect(run(good, 3, at(2)).fallback).toBe(false);
  });

  it('stays off where there is no such layer', () => {
    expect(
      run(good, 60, undefined, { ...ctx, fallbackKbps: undefined }).fallback,
    ).toBe(false);
  });
});
