import { describe, expect, it } from 'vitest';
import {
  deviceLastSeen,
  inviteExpiry,
  inviteState,
  inviteUses,
  matchesMember,
  memberIdentity,
  relativeTime,
  sortInvites,
  sortOtherDevices,
  timeUntil,
} from './settingsLists.ts';

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const ts = (ms: number) => ({ seconds: BigInt(Math.floor(ms / 1000)) });
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('matchesMember', () => {
  const m = { displayName: 'Bob Smith', username: 'bobby' };
  it('matches name, username and @username', () => {
    expect(matchesMember(m, '')).toBe(true);
    expect(matchesMember(m, 'smith')).toBe(true);
    expect(matchesMember(m, '@bob')).toBe(true);
    expect(matchesMember(m, 'BOB smi')).toBe(true);
    expect(matchesMember(m, 'alice')).toBe(false);
  });
});

describe('relativeTime / timeUntil', () => {
  it('describes the past', () => {
    expect(relativeTime(NOW - 10_000, NOW)).toBe('just now');
    expect(relativeTime(NOW - MIN, NOW)).toBe('1 minute ago');
    expect(relativeTime(NOW - 5 * HOUR, NOW)).toBe('5 hours ago');
    expect(relativeTime(NOW - 2 * DAY, NOW)).toBe('2 days ago');
    expect(relativeTime(NOW - 30 * DAY, NOW)).not.toMatch(/ago/);
  });

  it('describes the future', () => {
    expect(timeUntil(NOW + 30 * MIN, NOW)).toBe('in 30 minutes');
    expect(timeUntil(NOW + 5 * HOUR, NOW)).toBe('in 5 hours');
    expect(timeUntil(NOW + 7 * DAY, NOW)).toBe('in 7 days');
  });
});

describe('invites', () => {
  const base = { code: 'a', maxUses: 0, useCount: 2, revoked: false };

  it('derives the state', () => {
    expect(inviteState({ ...base, expiresAt: ts(NOW + DAY) }, NOW)).toBe(
      'active',
    );
    expect(inviteState({ ...base, expiresAt: ts(NOW - 1000) }, NOW)).toBe(
      'expired',
    );
    expect(inviteState({ ...base, maxUses: 2 }, NOW)).toBe('used-up');
    expect(inviteState({ ...base, revoked: true }, NOW)).toBe('revoked');
    expect(inviteState({ ...base, expiresAt: { seconds: 0n } }, NOW)).toBe(
      'active',
    );
  });

  it('describes uses and expiry', () => {
    expect(inviteUses(base)).toBe('2 uses');
    expect(inviteUses({ ...base, useCount: 1 })).toBe('1 use');
    expect(inviteUses({ ...base, maxUses: 10 })).toBe('2 of 10 uses');
    expect(inviteExpiry({ ...base, expiresAt: ts(NOW + 3 * DAY) }, NOW)).toBe(
      'Expires in 3 days',
    );
    expect(inviteExpiry(base, NOW)).toBe('Never expires');
    expect(inviteExpiry({ ...base, revoked: true }, NOW)).toBe('Revoked');
  });

  it('sorts active first, newest first', () => {
    const list = [
      { ...base, code: 'old', createdAt: ts(NOW - 3 * DAY) },
      { ...base, code: 'dead', revoked: true, createdAt: ts(NOW) },
      { ...base, code: 'new', createdAt: ts(NOW - DAY) },
    ];
    expect(sortInvites(list, NOW).map((i) => i.code)).toEqual([
      'new',
      'old',
      'dead',
    ]);
  });
});

describe('devices', () => {
  it('describes last activity', () => {
    expect(deviceLastSeen({ id: 'a', isCurrent: true }, NOW)).toBe(
      'Active now',
    );
    expect(
      deviceLastSeen(
        { id: 'a', isCurrent: false, lastSeenAt: ts(NOW - 2 * HOUR) },
        NOW,
      ),
    ).toBe('Last active 2 hours ago');
    expect(deviceLastSeen({ id: 'a', isCurrent: false }, NOW)).toMatch(
      /unknown/,
    );
  });

  it('drops the current device and sorts the rest by recency', () => {
    const list = [
      { id: 'cur', isCurrent: true, lastSeenAt: ts(NOW) },
      { id: 'old', isCurrent: false, lastSeenAt: ts(NOW - DAY) },
      { id: 'new', isCurrent: false, lastSeenAt: ts(NOW - MIN) },
      { id: 'never', isCurrent: false },
    ];
    expect(sortOtherDevices(list).map((d) => d.id)).toEqual([
      'new',
      'old',
      'never',
    ]);
  });
});

describe('memberIdentity', () => {
  it('prefers the nickname, then the display name, then the username', () => {
    const profile = { displayName: 'Ann', username: 'ann', avatarUrl: 'a.png' };
    expect(memberIdentity({ userId: 'u', nickname: 'Annie' }, profile)).toEqual(
      {
        userId: 'u',
        displayName: 'Annie',
        username: 'ann',
        avatarUrl: 'a.png',
      },
    );
    expect(memberIdentity({ userId: 'u' }, profile).displayName).toBe('Ann');
    expect(
      memberIdentity({ userId: 'u' }, { username: 'ann' }).displayName,
    ).toBe('ann');
    expect(memberIdentity({ userId: 'u' }, undefined)).toEqual({
      userId: 'u',
      displayName: 'Unknown',
      username: '',
      avatarUrl: undefined,
    });
  });
});
