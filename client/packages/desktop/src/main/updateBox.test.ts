import { describe, expect, it } from 'vitest';
import {
  boxPageHtml,
  boxView,
  isBoxAction,
  relaunchOutcome,
} from './updateBox.js';

describe('relaunchOutcome', () => {
  const now = 1_000_000_000;
  it('started: running the version the app quit to install, or later', () => {
    expect(
      relaunchOutcome({ version: '0.4.18', at: now - 5_000 }, '0.4.18', now),
    ).toBe('started');
    expect(relaunchOutcome({ version: '0.4.18', at: now }, '0.4.19', now)).toBe(
      'started',
    );
  });

  it('failed: the old version opened again', () => {
    expect(
      relaunchOutcome({ version: '0.4.18', at: now - 5_000 }, '0.4.17', now),
    ).toBe('failed');
    expect(relaunchOutcome({ version: '0.10.0', at: now }, '0.9.9', now)).toBe(
      'failed',
    );
  });

  it('none: no update, one long ago, or one dated in the future', () => {
    expect(relaunchOutcome(null, '0.4.17', now)).toBe('none');
    expect(
      relaunchOutcome(
        { version: '0.4.18', at: now - 16 * 60_000 },
        '0.4.17',
        now,
      ),
    ).toBe('none');
    expect(
      relaunchOutcome({ version: '0.4.18', at: now + 60_000 }, '0.4.17', now),
    ).toBe('none');
  });
});

describe('boxView', () => {
  it('words each step', () => {
    expect(boxView({ step: 'checking' })).toEqual({
      title: 'Checking for updates…',
      detail: '',
      percent: null,
      failed: false,
    });
    expect(boxView({ step: 'installing', version: '0.4.18' }).title).toBe(
      'Installing update…',
    );
    expect(boxView({ step: 'starting' }).title).toBe('Starting…');
  });

  it('draws a known download as a bar, an unknown one as indeterminate', () => {
    expect(
      boxView({ step: 'downloading', version: '0.4.18', percent: 42.7 }),
    ).toMatchObject({
      detail: 'Version 0.4.18 · 42%',
      percent: 42.7,
    });
    expect(
      boxView({ step: 'downloading', version: '0.4.18', percent: 140 }).percent,
    ).toBe(100);
    expect(
      boxView({ step: 'downloading', version: '0.4.18', percent: null }),
    ).toMatchObject({
      detail: 'Version 0.4.18',
      percent: null,
    });
  });

  it('says what failed and that the current version still works', () => {
    expect(
      boxView({ step: 'failed', during: 'download', currentVersion: '0.4.17' }),
    ).toEqual({
      title: "Couldn't download the update",
      detail: 'You can keep using version 0.4.17.',
      percent: null,
      failed: true,
    });
  });
});

describe('the page', () => {
  it('loads nothing from outside and has each button', () => {
    const html = boxPageHtml('data:image/png;base64,AAAA');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    for (const id of ['retry', 'continue', 'openRelease']) {
      expect(html).toContain(`id="${id}"`);
      expect(isBoxAction(id)).toBe(true);
    }
    expect(isBoxAction('quit')).toBe(false);
  });
});
