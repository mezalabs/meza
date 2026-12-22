import type { StoredUser } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { utf8Length } from '../../utils/utf8Length.ts';
import {
  bannerGradient,
  draftChanges,
  draftFromProfile,
  editsAfterSave,
  formatProfileDate,
  PROFILE_LIMITS,
  profileNames,
  validateDraft,
} from './profileModel.ts';

function profile(overrides: Partial<StoredUser> = {}): StoredUser {
  return {
    id: 'u1',
    username: 'sam',
    displayName: 'Sam',
    avatarUrl: '/media/a',
    emojiScale: 1,
    bio: 'hello',
    pronouns: 'they/them',
    bannerUrl: '',
    themeColorPrimary: 'e11d48',
    themeColorSecondary: '',
    simpleMode: false,
    dmPrivacy: '',
    friendRequestPrivacy: '',
    profilePrivacy: 'everyone',
    connections: [
      { platform: 'github', url: 'https://github.com/sam', label: '' },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('utf8Length', () => {
  it('counts bytes as the server does', () => {
    expect(utf8Length('abc')).toBe(3);
    expect(utf8Length('é')).toBe(2);
    expect(utf8Length('🎮')).toBe(4);
  });
});

describe('validateDraft', () => {
  const valid = draftFromProfile(profile());

  it('accepts a saved profile', () => {
    expect(validateDraft(valid)).toEqual({});
  });

  it('needs a display name', () => {
    expect(validateDraft({ ...valid, displayName: '   ' }).displayName).toMatch(
      /needs a display name/,
    );
  });

  it('counts a name in bytes, so eight emoji fit and nine do not', () => {
    expect(validateDraft({ ...valid, displayName: '🎮'.repeat(8) })).toEqual(
      {},
    );
    expect(
      validateDraft({ ...valid, displayName: '🎮'.repeat(9) }).displayName,
    ).toMatch(/too long/);
  });

  it('refuses line breaks in a name but allows them in the bio', () => {
    expect(
      validateDraft({ ...valid, displayName: 'a\nb' }).displayName,
    ).toBeDefined();
    expect(validateDraft({ ...valid, bio: 'line\nline' })).toEqual({});
  });

  it('caps the bio and pronouns', () => {
    expect(
      validateDraft({ ...valid, bio: 'x'.repeat(PROFILE_LIMITS.bio + 1) }).bio,
    ).toBeDefined();
    expect(
      validateDraft({
        ...valid,
        pronouns: 'x'.repeat(PROFILE_LIMITS.pronouns + 1),
      }).pronouns,
    ).toBeDefined();
  });

  it('wants web addresses for links', () => {
    const link = (url: string) => ({
      ...valid,
      connections: [{ platform: 'website' as const, url, label: '' }],
    });
    expect(validateDraft(link('')).connections).toBeDefined();
    expect(
      validateDraft(link('javascript:alert(1)')).connections,
    ).toBeDefined();
    expect(validateDraft(link('https://example.com'))).toEqual({});
  });

  it('checks links as the server does: lowercase scheme, labels in bytes', () => {
    const link = (url: string, label = '') => ({
      ...valid,
      connections: [{ platform: 'website' as const, url, label }],
    });
    expect(
      validateDraft(link('HTTPS://example.com')).connections,
    ).toBeDefined();
    expect(validateDraft(link('https://x.com', 'é'.repeat(25)))).toEqual({});
    expect(
      validateDraft(link('https://x.com', 'é'.repeat(26))).connections,
    ).toBeDefined();
  });
});

describe('draftChanges', () => {
  it('is null when nothing changed, whitespace aside', () => {
    const saved = profile();
    expect(draftChanges(saved, draftFromProfile(saved))).toBeNull();
    expect(
      draftChanges(saved, { ...draftFromProfile(saved), bio: ' hello \n' }),
    ).toBeNull();
  });

  it('sends only what changed, trimmed', () => {
    const saved = profile();
    expect(
      draftChanges(saved, {
        ...draftFromProfile(saved),
        displayName: '  Samuel ',
        pronouns: '',
      }),
    ).toEqual({ displayName: 'Samuel', pronouns: '' });
  });

  it('clears images and colours with an empty string', () => {
    const saved = profile({ bannerUrl: '/media/b' });
    expect(
      draftChanges(saved, {
        ...draftFromProfile(saved),
        avatarUrl: '',
        bannerUrl: '',
        themeColorPrimary: '',
      }),
    ).toEqual({ avatarUrl: '', bannerUrl: '', themeColorPrimary: '' });
  });

  it('clears links with clearConnections, as the server needs', () => {
    const saved = profile();
    expect(
      draftChanges(saved, { ...draftFromProfile(saved), connections: [] }),
    ).toEqual({ clearConnections: true });
  });

  it('does not count a display name equal to the username as a change', () => {
    const saved = profile({ displayName: '' });
    expect(draftChanges(saved, draftFromProfile(saved))).toBeNull();
  });
});

describe('profileNames', () => {
  it('leads with the nickname and keeps the display name', () => {
    expect(profileNames(profile(), 'Captain')).toEqual({
      primary: 'Captain',
      secondary: 'Sam',
    });
  });
  it('shows one name when there is no nickname, or it is the same', () => {
    expect(profileNames(profile())).toEqual({ primary: 'Sam' });
    expect(profileNames(profile(), 'Sam')).toEqual({ primary: 'Sam' });
    expect(profileNames(profile({ displayName: '' }))).toEqual({
      primary: 'sam',
    });
  });
});

describe('formatProfileDate', () => {
  it('formats a date and drops missing or zero ones', () => {
    expect(formatProfileDate('2026-12-01T12:00:00.000Z')).toMatch(/2026/);
    expect(formatProfileDate('')).toBeUndefined();
    expect(formatProfileDate('nonsense')).toBeUndefined();
    expect(formatProfileDate(new Date(0))).toBeUndefined();
  });
});

describe('bannerGradient', () => {
  it('runs from the primary to the secondary colour', () => {
    expect(
      bannerGradient({
        themeColorPrimary: '111111',
        themeColorSecondary: '222222',
      }),
    ).toBe('linear-gradient(135deg, #111111, #222222)');
    expect(
      bannerGradient({ themeColorPrimary: '111111', themeColorSecondary: '' }),
    ).toBe('linear-gradient(135deg, #111111, #111111)');
    expect(
      bannerGradient({ themeColorPrimary: '', themeColorSecondary: '222222' }),
    ).toBeUndefined();
  });
});

describe('editsAfterSave', () => {
  it('keeps edits made while the save was in flight', () => {
    const sent = { displayName: 'New name' };
    const current = { displayName: 'New name', bio: 'typed during the save' };
    expect(editsAfterSave(current, sent)).toEqual({
      bio: 'typed during the save',
    });
  });

  it('keeps a field changed again after it was sent', () => {
    const sent = { displayName: 'New name' };
    expect(editsAfterSave({ displayName: 'Newer name' }, sent)).toEqual({
      displayName: 'Newer name',
    });
  });

  it('drops every edit when nothing changed during the save', () => {
    const connections = [
      { platform: 'github' as const, url: 'https://x.y', label: '' },
    ];
    const sent = { bio: 'hi', connections };
    expect(editsAfterSave({ bio: 'hi', connections }, sent)).toEqual({});
  });
});
