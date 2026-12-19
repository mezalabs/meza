import type { UpdateStatus } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { releaseNotes, updateView, versionLabel } from './about.ts';

const idle: UpdateStatus = { state: 'idle' };
const offer = { version: '0.4.18', urgency: 'patch' } as const;
const releaseUrl = 'https://example.test/release';

describe('versionLabel and releaseNotes', () => {
  it('links a desktop version to its own release', () => {
    expect(versionLabel('0.4.17')).toBe('v0.4.17');
    expect(releaseNotes('0.4.17', true)).toEqual({
      label: 'v0.4.17',
      href: 'https://github.com/mezalabs/meza/releases/tag/desktop-v0.4.17',
    });
  });

  it('links web and mobile builds to the release list', () => {
    const web = 'a329cde6 (2026-12-19)';
    expect(versionLabel(web)).toBe(web);
    const list = {
      label: 'GitHub releases',
      href: 'https://github.com/mezalabs/meza/releases',
    };
    expect(releaseNotes(web, false)).toEqual(list);
    expect(releaseNotes(web, true)).toEqual(list);
    expect(releaseNotes('0.4.23', false)).toEqual(list);
  });
});

describe('updateView', () => {
  it('tells up to date, failed and unknown apart when the updater is idle', () => {
    expect(updateView(idle, 'none', false).kind).toBe('idle');
    expect(updateView(idle, 'pending', false).kind).toBe('checking');
    expect(updateView(idle, 'current', false).kind).toBe('current');
    expect(updateView(idle, 'failed', false)).toMatchObject({
      kind: 'failed',
      during: 'check',
    });
    expect(updateView(idle, 'unknown', false).kind).toBe('none-found');
  });

  it('shows a background check that is running', () => {
    expect(updateView({ state: 'checking' }, 'none', false).kind).toBe(
      'checking',
    );
  });

  it('shows an update on offer whatever the last check said', () => {
    for (const check of ['none', 'pending', 'failed', 'current'] as const) {
      expect(
        updateView(
          { state: 'downloading', ...offer, percent: 41.6 },
          check,
          false,
        ),
      ).toEqual({ kind: 'downloading', version: '0.4.18', percent: 42 });
      expect(updateView({ state: 'ready', ...offer }, check, false)).toEqual({
        kind: 'ready',
        version: '0.4.18',
      });
    }
  });

  it('links to the release on Linux, and downloads elsewhere', () => {
    const status = { state: 'available', ...offer, releaseUrl } as const;
    expect(updateView(status, 'available', true)).toEqual({
      kind: 'available',
      version: '0.4.18',
      releaseUrl,
    });
    expect(updateView(status, 'available', false)).toEqual({
      kind: 'downloading',
      version: '0.4.18',
      percent: null,
    });
  });

  it('tells a failed check from a failed download', () => {
    const message = 'x';
    expect(
      updateView({ state: 'error', message, during: 'check' }, 'none', false),
    ).toMatchObject({ kind: 'failed', during: 'check' });
    expect(
      updateView({ state: 'error', message }, 'available', false),
    ).toMatchObject({ kind: 'failed', during: 'update' });
    // The feed is broken, not the network: trying again may not help.
    expect(updateView({ state: 'error', message }, 'failed', false)).toEqual({
      kind: 'failed',
      during: 'check',
      manual: true,
    });
    expect(updateView(idle, 'failed', false)).toEqual({
      kind: 'failed',
      during: 'check',
      manual: false,
    });
    // A network error during the download is reported as idle.
    expect(updateView(idle, 'available', false)).toMatchObject({
      kind: 'failed',
      during: 'update',
    });
    expect(updateView(idle, 'available', true).kind).toBe('idle');
  });
});
