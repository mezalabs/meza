import { describe, expect, it } from 'vitest';
import {
  canCheck,
  getUrgency,
  isNewer,
  onFailed,
  onNotOffered,
  onOffered,
  releaseUrl,
  type UpdateFlow,
} from './updateFlow.js';

const none: UpdateFlow = { phase: 'none' };
const at = (
  phase: 'available' | 'downloading' | 'ready' | 'installing',
  version = '0.4.10',
): UpdateFlow => ({ phase, version });

describe('isNewer', () => {
  it('compares numerically, not as text', () => {
    expect(isNewer('0.4.10', '0.4.9')).toBe(true);
    expect(isNewer('0.4.9', '0.4.10')).toBe(false);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.4.10', '0.4.10')).toBe(false);
  });
});

describe('getUrgency', () => {
  it('rates the jump from the running version', () => {
    expect(getUrgency('0.4.9', '0.4.11')).toBe('patch');
    expect(getUrgency('0.4.9', '0.6.0')).toBe('minor');
    expect(getUrgency('0.4.9', '1.0.0')).toBe('major');
  });
});

describe('canCheck', () => {
  it('keeps checking while an update waits to be installed', () => {
    expect(canCheck(none)).toBe(true);
    expect(canCheck(at('available'))).toBe(true);
    expect(canCheck(at('ready'))).toBe(true);
  });

  it('leaves a running download or install alone', () => {
    expect(canCheck(at('downloading'))).toBe(false);
    expect(canCheck(at('installing'))).toBe(false);
  });
});

describe('onOffered', () => {
  it('downloads the offered version, or only announces it', () => {
    expect(onOffered(none, '0.4.11', true)).toEqual(
      at('downloading', '0.4.11'),
    );
    expect(onOffered(none, '0.4.11', false)).toEqual(at('available', '0.4.11'));
  });

  it('replaces a pending update with a newer one', () => {
    expect(onOffered(at('ready'), '0.4.11', true)).toEqual(
      at('downloading', '0.4.11'),
    );
  });

  it('does not download the pending version again, or an older one', () => {
    const ready = at('ready');
    expect(onOffered(ready, '0.4.10', true)).toBe(ready);
    expect(onOffered(ready, '0.4.9', true)).toBe(ready);
  });

  it('never relabels a running download or install', () => {
    for (const flow of [at('downloading'), at('installing')]) {
      expect(onOffered(flow, '0.4.11', true)).toBe(flow);
    }
  });

  it('announces the newest version on Linux', () => {
    expect(onOffered(at('available'), '0.4.11', false)).toEqual(
      at('available', '0.4.11'),
    );
  });
});

describe('onNotOffered', () => {
  it('withdraws an announcement but keeps a downloaded update', () => {
    expect(onNotOffered(at('available'))).toEqual(none);
    expect(onNotOffered(at('ready'))).toEqual(at('ready'));
  });
});

describe('onFailed', () => {
  it('keeps an update on offer when only the check failed', () => {
    expect(onFailed(at('ready'))).toEqual(at('ready'));
    expect(onFailed(at('available'))).toEqual(at('available'));
  });

  it('starts over after a failed download or install', () => {
    for (const flow of [at('downloading'), at('installing')]) {
      const after = onFailed(flow);
      expect(after).toEqual(none);
      expect(canCheck(after)).toBe(true);
      expect(onOffered(after, '0.4.10', true)).toEqual(at('downloading'));
    }
  });
});

describe('releaseUrl', () => {
  it('links the desktop tag for a known version', () => {
    expect(releaseUrl('0.4.5')).toBe(
      'https://github.com/mezalabs/meza/releases/tag/desktop-v0.4.5',
    );
  });

  it('falls back to the release list', () => {
    expect(releaseUrl()).toBe('https://github.com/mezalabs/meza/releases');
    expect(releaseUrl('')).toBe('https://github.com/mezalabs/meza/releases');
    expect(releaseUrl('0.4.5/../../x')).toBe(
      'https://github.com/mezalabs/meza/releases',
    );
  });
});
