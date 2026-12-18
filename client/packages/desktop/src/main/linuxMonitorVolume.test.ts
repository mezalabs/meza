import { describe, expect, it } from 'vitest';
import {
  isMonitorTurnedDown,
  parseVolumePercents,
} from './linuxMonitorVolume.js';

describe('parseVolumePercents', () => {
  it('reads each channel of pactl get-source-volume', () => {
    const out =
      'Volume: front-left: 5140 /   8% / -66.33 dB,   front-right: 5140 /   8% / -66.33 dB\n        balance 0.00\n';
    expect(parseVolumePercents(out)).toEqual([8, 8]);
  });

  it('reads a mono source', () => {
    expect(
      parseVolumePercents('Volume: mono: 65536 / 100% / 0.00 dB\n'),
    ).toEqual([100]);
  });
});

describe('isMonitorTurnedDown', () => {
  it('is true when any channel is below 100%', () => {
    expect(isMonitorTurnedDown([8, 8])).toBe(true);
    expect(isMonitorTurnedDown([100, 99])).toBe(true);
  });

  it('leaves 100% and above alone, and unreadable output', () => {
    expect(isMonitorTurnedDown([100, 100])).toBe(false);
    expect(isMonitorTurnedDown([150])).toBe(false);
    expect(isMonitorTurnedDown([])).toBe(false);
  });
});
