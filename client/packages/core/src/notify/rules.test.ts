import { describe, expect, it } from 'vitest';
import {
  decideNotify,
  defaultPref,
  isDefaultPref,
  isMutedAt,
  type NotifyLevel,
  type NotifyPref,
  type NotifyScope,
  nextMuteExpiry,
  type ResolvedPrefs,
  resolvePrefs,
} from './rules.ts';

const now = Date.UTC(2026, 11, 11, 12);
const hour = 3_600_000;

function pref(
  scopeType: NotifyScope,
  patch: Partial<NotifyPref> = {},
): NotifyPref {
  return {
    ...defaultPref(scopeType, scopeType === 'global' ? '' : 'x'),
    ...patch,
  };
}
const level = (scope: NotifyScope, l: NotifyLevel) => pref(scope, { level: l });

describe('resolvePrefs: level precedence', () => {
  it.each([
    ['nothing set defaults to all', {}, 'all', 'default'],
    [
      'global only',
      { global: level('global', 'nothing') },
      'nothing',
      'global',
    ],
    [
      'server beats global',
      {
        global: level('global', 'nothing'),
        server: level('server', 'mentions_only'),
      },
      'mentions_only',
      'server',
    ],
    [
      'category beats server',
      {
        server: level('server', 'nothing'),
        category: level('category', 'all'),
      },
      'all',
      'category',
    ],
    [
      'channel beats category',
      {
        server: level('server', 'all'),
        category: level('category', 'nothing'),
        channel: level('channel', 'mentions_only'),
      },
      'mentions_only',
      'channel',
    ],
    [
      'mute-only channel inherits',
      {
        server: level('server', 'mentions_only'),
        channel: pref('channel', { muted: true }),
      },
      'mentions_only',
      'server',
    ],
  ] as const)('%s', (_name, scoped, want, from) => {
    const r = resolvePrefs(scoped, now);
    expect(r.level).toBe(want);
    expect(r.levelFrom).toBe(from);
  });
});

describe('mutes', () => {
  it.each([
    ['not muted', {}, false],
    [
      'channel muted indefinitely',
      { channel: pref('channel', { muted: true }) },
      true,
    ],
    [
      'channel muted until later',
      { channel: pref('channel', { muted: true, muteEndsAt: now + hour }) },
      true,
    ],
    [
      'expired channel mute',
      { channel: pref('channel', { muted: true, muteEndsAt: now - 1 }) },
      false,
    ],
    [
      'mute ending exactly now has expired',
      { channel: pref('channel', { muted: true, muteEndsAt: now }) },
      false,
    ],
    [
      'category mute covers the channel',
      { category: pref('category', { muted: true }) },
      true,
    ],
    [
      'server mute covers the channel',
      { server: pref('server', { muted: true }) },
      true,
    ],
  ] as const)('%s', (_name, scoped, want) => {
    expect(resolvePrefs(scoped, now).muted).toBe(want);
  });

  it('a timed mute ends', () => {
    const s = {
      channel: pref('channel', { muted: true, muteEndsAt: now + 15 * 60_000 }),
    };
    const facts = {
      isDM: false,
      directMention: false,
      everyone: false,
      roleMention: false,
    };
    expect(decideNotify(resolvePrefs(s, now), facts).notify).toBe(false);
    expect(decideNotify(resolvePrefs(s, now + 16 * 60_000), facts).notify).toBe(
      true,
    );
  });

  it('isMutedAt ignores an end time without muted', () => {
    expect(isMutedAt(pref('channel', { muteEndsAt: now + hour }), now)).toBe(
      false,
    );
  });
});

describe('server flags', () => {
  it('default to mobile push on, nothing suppressed', () => {
    const r = resolvePrefs({}, now);
    expect(r).toMatchObject({
      mobilePush: true,
      suppressEveryone: false,
      suppressRoles: false,
    });
  });
  it('come from the server row only', () => {
    const r = resolvePrefs(
      {
        channel: pref('channel', { suppressEveryone: true, mobilePush: false }),
      },
      now,
    );
    expect(r).toMatchObject({ mobilePush: true, suppressEveryone: false });
  });
});

describe('decideNotify', () => {
  const base: ResolvedPrefs = {
    level: 'all',
    levelFrom: 'default',
    muted: false,
    suppressEveryone: false,
    suppressRoles: false,
    mobilePush: true,
  };
  const all = base;
  const mentions = { ...base, level: 'mentions_only' as const };
  const nothing = { ...base, level: 'nothing' as const };
  const muted = (r: ResolvedPrefs) => ({ ...r, muted: true });
  const facts = (f: Partial<Parameters<typeof decideNotify>[1]> = {}) => ({
    isDM: false,
    directMention: false,
    everyone: false,
    roleMention: false,
    ...f,
  });
  const yes = { notify: true, mention: true };
  const plainYes = { notify: true, mention: false };
  const no = { notify: false, mention: false };

  it.each([
    ['all: plain', all, facts(), plainYes],
    ['all: direct', all, facts({ directMention: true }), yes],
    ['mentions: plain is silent', mentions, facts(), no],
    ['mentions: direct', mentions, facts({ directMention: true }), yes],
    ['mentions: @everyone', mentions, facts({ everyone: true }), yes],
    ['mentions: role', mentions, facts({ roleMention: true }), yes],
    ['nothing: direct is silent', nothing, facts({ directMention: true }), no],
    ['muted: plain is silent', muted(all), facts(), no],
    [
      'muted: direct mention gets through',
      muted(all),
      facts({ directMention: true }),
      yes,
    ],
    [
      'muted: @everyone stays silent',
      muted(all),
      facts({ everyone: true }),
      no,
    ],
    [
      'muted: role stays silent',
      muted(mentions),
      facts({ roleMention: true }),
      no,
    ],
    [
      'muted nothing: direct stays silent',
      muted(nothing),
      facts({ directMention: true }),
      no,
    ],
    [
      'suppressed @everyone is ordinary under all',
      { ...all, suppressEveryone: true },
      facts({ everyone: true }),
      plainYes,
    ],
    [
      'suppressed @everyone is silent under mentions',
      { ...mentions, suppressEveryone: true },
      facts({ everyone: true }),
      no,
    ],
    [
      'suppressed roles are silent under mentions',
      { ...mentions, suppressRoles: true },
      facts({ roleMention: true }),
      no,
    ],
    [
      'suppressing @everyone keeps roles',
      { ...mentions, suppressEveryone: true },
      facts({ roleMention: true }),
      yes,
    ],
    [
      'suppress flags never hide a direct mention',
      { ...mentions, suppressEveryone: true, suppressRoles: true },
      facts({ directMention: true, everyone: true, roleMention: true }),
      yes,
    ],
    ['dm under all', all, facts({ isDM: true }), yes],
    ['dm under mentions', mentions, facts({ isDM: true }), yes],
    ['dm under nothing is silent', nothing, facts({ isDM: true }), no],
    ['muted dm is silent', muted(all), facts({ isDM: true }), no],
    [
      'muted dm with a direct mention notifies',
      muted(all),
      facts({ isDM: true, directMention: true }),
      yes,
    ],
  ] as const)('%s', (_name, r, m, want) => {
    expect(decideNotify(r, m)).toEqual(want);
  });
});

describe('helpers', () => {
  it('isDefaultPref', () => {
    expect(isDefaultPref(defaultPref('channel', 'c'))).toBe(true);
    expect(isDefaultPref(pref('channel', { muted: true }))).toBe(false);
    expect(isDefaultPref(pref('server', { mobilePush: false }))).toBe(false);
    expect(isDefaultPref(pref('server', { level: 'all' }))).toBe(false);
  });

  it('nextMuteExpiry picks the earliest future end', () => {
    expect(
      nextMuteExpiry(
        [
          pref('channel', { muted: true, muteEndsAt: now + 3 * hour }),
          pref('channel', { muted: true, muteEndsAt: now + hour }),
          pref('channel', { muted: true, muteEndsAt: now - hour }),
          pref('channel', { muted: true }),
          pref('channel', { muteEndsAt: now + 1 }),
        ],
        now,
      ),
    ).toBe(now + hour);
    expect(nextMuteExpiry([], now)).toBeUndefined();
  });
});
