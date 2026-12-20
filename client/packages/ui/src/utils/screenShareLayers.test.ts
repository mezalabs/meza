import { describe, expect, it } from 'vitest';
import {
  initialLayerState,
  isEncoderSlow,
  type LayerContext,
  type LayerInterval,
  type LayerState,
  scalesFor,
  stepLayers,
} from './screenShareLayers.ts';

const ctx: LayerContext = {
  mayScale: true,
  targetFps: 30,
};
const capture = { seconds: 0.5, captureHeight: 1080, captureWidth: 1920 };

/** A fast machine on a fast line. */
const good: LayerInterval = {
  ...capture,
  captureFps: 30,
  encodedFps: 30,
  avgEncodeMs: 9,
  targetKbps: 5_000,
};
/** Measured with the encoder on two cores. */
const noCpu: LayerInterval = {
  ...good,
  encodedFps: 8,
  avgEncodeMs: 120,
};
const noUpload: LayerInterval = {
  ...good,
  targetKbps: 1_200,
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

/** A share that has been running for a while, past the start's exceptions. */
const running = (): LayerState => ({ ...initialLayerState(), clockMs: 60_000 });

describe('scalesFor', () => {
  it('never goes below 540 lines', () => {
    expect(scalesFor(1080, 1920)).toEqual([1, 1.5, 2]);
    expect(scalesFor(2160, 3840)).toEqual([1, 1.5, 2, 3, 4]);
    expect(scalesFor(720, 1280)).toEqual([1]);
    expect(scalesFor(undefined, undefined)).toEqual([1]);
  });

  it('keeps a narrow window above the small layer', () => {
    expect(scalesFor(1080, 500)).toEqual([1]);
    expect(scalesFor(1080, 540)).toEqual([1]);
    expect(scalesFor(1080, 608)).toEqual([1, 1.5]);
  });
});

describe('resolution', () => {
  it('keeps full size while there is CPU and bitrate', () => {
    expect(run(good, 60).scale).toBe(1);
  });

  it('steps down every three seconds while the encoder is out of CPU', () => {
    expect(run(noCpu, 2.5).scale).toBe(1);
    expect(run(noCpu, 3).scale).toBe(1.5);
    expect(run(noCpu, 6).scale).toBe(2);
    expect(run(noCpu, 14).scale).toBe(2);
  });

  it('lets an encoder that only starts slowly get up to speed', () => {
    // Measured at 1080p30 with four cores free.
    const starts = [
      [16, 60],
      [17, 55],
      [20, 48],
      [18, 52],
      [22, 44],
      [20, 48],
      [24, 40],
      [24, 40],
      [23, 41],
      [26, 34],
      [28, 30],
      [30, 25],
    ];
    let state = initialLayerState();
    for (const [encodedFps, avgEncodeMs] of starts) {
      state = stepLayers(state, { ...good, encodedFps, avgEncodeMs }, ctx);
      expect(state.scale).toBe(1);
    }
    expect(run(good, 60, state).scale).toBe(1);
  });

  it('does not step down for a short blip', () => {
    let state = run(good, 20);
    state = run(noCpu, 1, state);
    expect(state.scale).toBe(1);
    expect(run(good, 5, state).scale).toBe(1);
  });

  it('steps down for an encoder that stays a little too slow', () => {
    const mild = { ...good, encodedFps: 22, avgEncodeMs: 45 };
    expect(run(mild, 7).scale).toBe(1);
    expect(run(mild, 8).scale).toBe(1.5);
  });

  it('goes straight to a size the bitrate is enough for', () => {
    expect(run(noUpload, 1.5).scale).toBe(2);
    expect(run({ ...noUpload, targetKbps: 2_000 }, 1.5).scale).toBe(1.5);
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
      const before = run(i, 4, undefined, sharp);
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

  it('sits out the estimate climbing at the start of a 60 fps share', () => {
    // Measured on an unlimited line; 5600 kbps is what 1080p60 needs.
    const climb = [3_821, 4_336, 4_336, 4_637, 5_113, 5_617, 5_617, 6_029];
    let state = initialLayerState();
    for (const targetKbps of [...climb, ...Array(20).fill(7_000)]) {
      state = stepLayers(
        state,
        { ...good, captureFps: 60, encodedFps: 60, targetKbps },
        { ...ctx, targetFps: 60 },
      );
      expect(state.scale).toBe(1);
    }
  });

  it('but scales down after it if the line is not fast enough', () => {
    const slowLine = { ...good, captureFps: 60, encodedFps: 60 };
    const at60 = { ...ctx, targetFps: 60 };
    const i = { ...slowLine, targetKbps: 4_500 };
    expect(run(i, 5, undefined, at60).scale).toBe(1);
    expect(run(i, 6.5, undefined, at60).scale).toBe(1.5);
  });

  it('comes back up step by step once the upload recovers', () => {
    let state = run(noUpload, 2);
    expect(state.scale).toBe(2);
    state = run(good, 2.5, state);
    expect(state.scale).toBe(1.5);
    expect(run(good, 2.5, state).scale).toBe(1);
  });

  it('recovers when the captured window shrinks while scaled down', () => {
    const scaled = run(noUpload, 2);
    expect(scaled.scale).toBe(2);
    // 800 lines: half of that is under the minimum.
    const small = { ...good, captureWidth: 1280, captureHeight: 800 };
    const next = stepLayers(scaled, small, ctx);
    expect(next.scale).toBe(1);
    expect(run(small, 600, next).scale).toBe(1);

    // From a third of 2160 lines to 1200: half is the most it may scale.
    const from4k = { ...initialLayerState(), scale: 3 };
    const mid = { ...good, captureWidth: 1600, captureHeight: 1200 };
    expect(stepLayers(from4k, mid, ctx).scale).toBe(2);
  });

  it('never scales a phone-shaped window, and undoes it if it became one', () => {
    const phone = { captureWidth: 500, captureHeight: 1080 };
    expect(run({ ...noCpu, ...phone }, 60).scale).toBe(1);
    expect(run({ ...noUpload, ...phone, targetKbps: 300 }, 60).scale).toBe(1);
    const scaled = run(noUpload, 2);
    expect(stepLayers(scaled, { ...good, ...phone }, ctx).scale).toBe(1);
  });

  it('keeps its size while the capture size is unknown', () => {
    const scaled = run(noUpload, 2);
    const unknown = { ...good, captureHeight: undefined };
    expect(run(unknown, 10, scaled).scale).toBe(2);
  });

  it('tries again after 15 seconds, then waits twice as long each time', () => {
    let state = run(noCpu, 3, running());
    for (const hold of [15, 30, 60]) {
      expect(state.scale).toBe(1.5);
      expect(run(good, hold - 1, state).scale).toBe(1.5);
      state = run(good, hold, state);
      expect(state.scale).toBe(1);
      state = run(noCpu, 3, state);
    }
  });

  it('changes size rarely when the machine is on the edge', () => {
    // Fine at 720p, too slow at 1080p, for 20 minutes.
    let state = running();
    let changes = 0;
    for (let t = 0; t < 1_200; t += 0.5) {
      const next = stepLayers(state, state.scale === 1 ? noCpu : good, ctx);
      if (next.scale !== state.scale) changes++;
      state = next;
    }
    // Down, and six tries with doubling waits.
    expect(changes).toBeLessThanOrEqual(13);
  });
});

describe('hardware encoders', () => {
  /** Keeping up, with a latency software could only have under heavy load. */
  const hardware = (fps: number, ms: number): LayerInterval => ({
    ...good,
    hardware: true,
    captureFps: fps,
    encodedFps: fps,
    avgEncodeMs: ms,
    targetKbps: 8_000,
  });
  const at = (fps: number): LayerContext => ({
    ...ctx,
    targetFps: fps,
  });

  it.each([
    [30, 12],
    [30, 20],
    [30, 40],
    [60, 12],
    [60, 20],
  ])('at %i fps and %i ms, recover from a starved start', (fps, ms) => {
    const started = run(
      { ...hardware(fps, ms), targetKbps: 1_200 },
      1.5,
      undefined,
      at(fps),
    );
    expect(started.scale).toBe(2);
    const recovered = run(hardware(fps, ms), 14, started, at(fps));
    expect(recovered.scale).toBe(1);
    expect(run(hardware(fps, ms), 60, recovered, at(fps)).scale).toBe(1);
  });

  it('a software encoder goes up only if it has time to spare', () => {
    const starved = (ms: number) => run({ ...noUpload, avgEncodeMs: ms }, 1.5);
    const after = (ms: number) =>
      run({ ...good, avgEncodeMs: ms }, 14, starved(ms)).scale;
    expect(after(20)).toBe(1);
    expect(after(30)).toBe(2);
  });

  it('do not go up while missing frames', () => {
    const behind = { ...hardware(60, 12), encodedFps: 40 };
    const scaled = { ...initialLayerState(), scale: 1.5 };
    const after = run(behind, 60, scaled, at(60));
    expect(after).toMatchObject({ scale: 1.5 });
  });

  it('hold back longer after each try that proves too much', () => {
    // Keeps up at 720p, not at 1080p (the game has the GPU), for 20 minutes.
    let state = running();
    let changes = 0;
    for (let t = 0; t < 1_200; t += 0.5) {
      const next = stepLayers(
        state,
        state.scale === 1
          ? { ...hardware(60, 45), encodedFps: 35 }
          : hardware(60, 14),
        at(60),
      );
      if (next.scale !== state.scale) changes++;
      state = next;
    }
    // Down, and six tries with doubling waits.
    expect(changes).toBeLessThanOrEqual(13);
  });
});

describe('scaledForCpu', () => {
  it('lasts until full size fits again', () => {
    let state = run(noCpu, 3, running());
    expect(state).toMatchObject({ scale: 1.5, scaledForCpu: true });
    state = run(good, 14, state);
    expect(state.scaledForCpu).toBe(true);
    state = run(good, 1, state);
    expect(state).toMatchObject({ scale: 1, scaledForCpu: false });
  });

  it('is not set for lack of bitrate, nor while sharp', () => {
    expect(run(noUpload, 5).scaledForCpu).toBe(false);
    const sharp = { ...ctx, mayScale: false };
    expect(stepLayers(run(noCpu, 3), noCpu, sharp).scaledForCpu).toBe(false);
  });
});

describe('isEncoderSlow', () => {
  it('needs both missed frames and a full frame interval of work', () => {
    expect(isEncoderSlow(noCpu, 30)).toBe(true);
    expect(isEncoderSlow({ ...good, avgEncodeMs: 40 }, 30)).toBe(false);
    expect(isEncoderSlow({ ...good, encodedFps: 10 }, 30)).toBe(false);
    expect(isEncoderSlow(capture, 30)).toBe(false);
  });
});
