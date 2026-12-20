import { describe, expect, it } from 'vitest';
import { initialAutoState, stepAuto } from './screenShareAuto.ts';
import {
  initialLayerState,
  isEncoderSlow,
  type LayerInterval,
  stepLayers,
} from './screenShareLayers.ts';

describe('Auto and layers together', () => {
  it('a flat game on a busy computer settles at smooth', () => {
    // Keeps up at 720p only; 55% of the picture is one colour throughout.
    let auto = initialAutoState();
    let layers = initialLayerState();
    let switches = 0;
    let droppingSeconds = 0;
    for (let t = 0; t < 1_200; t += 0.5) {
      const fits = layers.scale > 1;
      const i: LayerInterval = {
        seconds: 0.5,
        captureFps: 30,
        captureWidth: 1920,
        captureHeight: 1080,
        encodedFps: fits ? 30 : 8,
        avgEncodeMs: fits ? 9 : 120,
        targetKbps: 5_000,
      };
      const r = stepAuto(
        auto,
        {
          seconds: 0.5,
          captureFps: 30,
          demand: 0.9,
          flatShare: 0.55,
          outOfCpu: layers.scaledForCpu || isEncoderSlow(i, 30),
        },
        30,
      );
      auto = r.state;
      if (r.switched) switches++;
      layers = stepLayers(layers, i, {
        mayScale: auto.priority === 'smoothness',
        targetFps: 30,
      });
      if (!fits) droppingSeconds += 0.5;
    }
    expect(auto.priority).toBe('smoothness');
    expect(switches).toBe(1);
    // The first few seconds, then a three-second try at full size after each
    // of the doubling holds: 15 s, 30 s and so on.
    expect(droppingSeconds).toBeLessThan(30);
  });
});
