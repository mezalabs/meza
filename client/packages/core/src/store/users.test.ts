import { beforeEach, describe, expect, it } from 'vitest';
import { publicUserToStored } from '../api/auth.ts';
import { storedUser } from '../testing/profiles.ts';
import { mergePublicProfile, useUsersStore } from './users.ts';

/** A profile as GetProfile returns it to someone allowed to see all of it. */
const fullProfile = storedUser;

function publicUser(overrides: Record<string, unknown> = {}) {
  return publicUserToStored({
    id: 'u1',
    username: 'crobhu',
    displayName: 'Crob 2',
    avatarUrl: '/media/a2',
    bio: 'new bio',
    pronouns: 'they/them',
    bannerUrl: '/media/b2',
    themeColorPrimary: '000000',
    themeColorSecondary: 'ffffff',
    ...overrides,
  });
}

describe('mergePublicProfile', () => {
  it('takes a new profile as it is', () => {
    expect(mergePublicProfile(undefined, publicUser())).toEqual(publicUser());
  });

  it('keeps connections and createdAt, which a PublicUser never has', () => {
    const merged = mergePublicProfile(fullProfile(), publicUser());
    expect(merged.connections).toHaveLength(1);
    expect(merged.createdAt).toBe('2026-12-01T00:00:00.000Z');
    expect(merged.displayName).toBe('Crob 2');
    expect(merged.bio).toBe('new bio');
    expect(merged.bannerUrl).toBe('/media/b2');
  });

  it('applies a cleared bio from a full PublicUser', () => {
    expect(mergePublicProfile(fullProfile(), publicUser({ bio: '' })).bio).toBe(
      '',
    );
  });

  it('keeps the extended fields a limited PublicUser withheld', () => {
    const merged = mergePublicProfile(
      fullProfile(),
      publicUser({
        bio: '',
        pronouns: '',
        bannerUrl: '',
        themeColorPrimary: '',
        themeColorSecondary: '',
        profileLimited: true,
      }),
    );
    expect(merged.displayName).toBe('Crob 2');
    expect(merged.avatarUrl).toBe('/media/a2');
    expect(merged.bio).toBe('streaming most nights');
    expect(merged.pronouns).toBe('he/him');
    expect(merged.bannerUrl).toBe('/media/b');
    expect(merged.themeColorPrimary).toBe('e11d48');
    expect(merged.profileLimited).toBe(false);
  });

  it('drops what it held when a per-viewer list says hidden', () => {
    const merged = mergePublicProfile(
      fullProfile(),
      publicUser({
        bio: '',
        pronouns: '',
        bannerUrl: '',
        themeColorPrimary: '',
        themeColorSecondary: '',
        profileLimited: true,
      }),
      { forViewer: true },
    );
    expect(merged.displayName).toBe('Crob 2');
    expect(merged.bio).toBe('');
    expect(merged.bannerUrl).toBe('');
    expect(merged.connections).toHaveLength(0);
    expect(merged.createdAt).toBe('');
    expect(merged.profileLimited).toBe(true);
  });

  it('lifts the limit when a full PublicUser arrives', () => {
    const merged = mergePublicProfile(
      fullProfile({ profileLimited: true, bio: '' }),
      publicUser(),
    );
    expect(merged.profileLimited).toBe(false);
    expect(merged.bio).toBe('new bio');
  });
});

describe('useUsersStore.mergePublicProfiles', () => {
  beforeEach(() => {
    useUsersStore.setState({ profiles: {}, profileFetchedAt: {} });
  });

  it('never marks a partial profile fresh, so readers fetch the rest', () => {
    const store = useUsersStore.getState();
    store.setProfile('u1', fullProfile());
    expect(useUsersStore.getState().isProfileFresh('u1', 60_000)).toBe(true);

    store.mergePublicProfiles([publicUser()]);

    const state = useUsersStore.getState();
    expect(state.isProfileFresh('u1', 60_000)).toBe(false);
    expect(state.profiles.u1?.connections).toHaveLength(1);
    expect(state.profiles.u1?.displayName).toBe('Crob 2');
  });
});
