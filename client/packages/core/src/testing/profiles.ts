import type { StoredUser } from '../store/auth.ts';

/** A complete profile, as GetProfile returns it, for tests to adjust. */
export function storedUser(overrides: Partial<StoredUser> = {}): StoredUser {
  return {
    id: 'u1',
    username: 'crobhu',
    displayName: 'Crob',
    avatarUrl: '/media/a',
    emojiScale: 1,
    bio: 'streaming most nights',
    pronouns: 'he/him',
    bannerUrl: '/media/b',
    themeColorPrimary: 'e11d48',
    themeColorSecondary: '7c3aed',
    simpleMode: false,
    dmPrivacy: '',
    friendRequestPrivacy: '',
    profilePrivacy: '',
    connections: [
      { platform: 'github', url: 'https://github.com/x', label: 'x' },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    profileLimited: false,
    ...overrides,
  };
}
