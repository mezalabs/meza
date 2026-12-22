import { beforeEach, describe, expect, it } from 'vitest';
import { publicUserToStored } from '../api/auth.ts';
import { storedUser } from '../testing/profiles.ts';
import { mergeMemberProfile, useUsersStore, withIdentity } from './users.ts';

/** A ListMembers profile, for a viewer allowed to see all of it. */
function memberProfile(overrides: Record<string, unknown> = {}) {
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

const hidden = {
  bio: '',
  pronouns: '',
  bannerUrl: '',
  themeColorPrimary: '',
  themeColorSecondary: '',
  profileLimited: true,
};

const identity = {
  id: 'u1',
  username: 'crobhu',
  displayName: 'Crob 2',
  avatarUrl: '/media/a2',
};

describe('withIdentity', () => {
  it('changes only the name and avatar of what is held', () => {
    const merged = withIdentity(storedUser(), identity);
    expect(merged.displayName).toBe('Crob 2');
    expect(merged.avatarUrl).toBe('/media/a2');
    expect(merged.bio).toBe('streaming most nights');
    expect(merged.connections).toHaveLength(1);
    expect(merged.createdAt).toBe('2026-12-01T00:00:00.000Z');
    expect(merged.profileLimited).toBe(false);
  });

  it('holds just the identity when nothing was held', () => {
    const merged = withIdentity(undefined, identity);
    expect(merged.displayName).toBe('Crob 2');
    expect(merged.bio).toBe('');
    expect(merged.profileLimited).toBeUndefined();
  });
});

describe('mergeMemberProfile', () => {
  it('takes a new profile as it is', () => {
    expect(mergeMemberProfile(undefined, memberProfile())).toEqual(
      memberProfile(),
    );
  });

  it('keeps connections and createdAt, which a PublicUser never has', () => {
    const merged = mergeMemberProfile(storedUser(), memberProfile());
    expect(merged.connections).toHaveLength(1);
    expect(merged.createdAt).toBe('2026-12-01T00:00:00.000Z');
    expect(merged.bio).toBe('new bio');
    expect(merged.bannerUrl).toBe('/media/b2');
  });

  it('applies a cleared bio', () => {
    expect(
      mergeMemberProfile(storedUser(), memberProfile({ bio: '' })).bio,
    ).toBe('');
  });

  it('drops everything held when the list hides the profile', () => {
    const merged = mergeMemberProfile(storedUser(), memberProfile(hidden));
    expect(merged.displayName).toBe('Crob 2');
    expect(merged.bio).toBe('');
    expect(merged.bannerUrl).toBe('');
    expect(merged.connections).toHaveLength(0);
    expect(merged.createdAt).toBe('');
    expect(merged.profileLimited).toBe(true);
  });

  it('lifts the limit when a full profile arrives', () => {
    const merged = mergeMemberProfile(
      storedUser({ profileLimited: true, bio: '' }),
      memberProfile(),
    );
    expect(merged.profileLimited).toBe(false);
    expect(merged.bio).toBe('new bio');
  });
});

describe('useUsersStore', () => {
  beforeEach(() => {
    useUsersStore.setState({ profiles: {}, profileFetchedAt: {} });
  });

  it('marks a profile stale when its identity changes, so readers refetch', () => {
    const store = useUsersStore.getState();
    store.setProfile('u1', storedUser());
    expect(useUsersStore.getState().isProfileFresh('u1')).toBe(true);

    store.mergeIdentities([identity]);

    const state = useUsersStore.getState();
    expect(state.isProfileFresh('u1')).toBe(false);
    expect(state.profiles.u1?.connections).toHaveLength(1);
    expect(state.profiles.u1?.displayName).toBe('Crob 2');
  });

  it('asks again when a member list shows a profile that was hidden', () => {
    const store = useUsersStore.getState();
    store.setProfile('u1', storedUser({ profileLimited: true, bio: '' }));
    store.mergeMemberProfiles([memberProfile()]);
    expect(useUsersStore.getState().isProfileFresh('u1')).toBe(false);
  });

  it('asks again after a block changes what may be seen', () => {
    const store = useUsersStore.getState();
    store.setProfile('u1', storedUser());
    store.markProfileStale('u1');
    expect(useUsersStore.getState().isProfileFresh('u1')).toBe(false);
    expect(useUsersStore.getState().profiles.u1?.bio).toBe(
      'streaming most nights',
    );
  });

  it('leaves a fetched profile fresh across a member-list load', () => {
    const store = useUsersStore.getState();
    store.setProfile('u1', storedUser());
    store.mergeMemberProfiles([memberProfile()]);
    expect(useUsersStore.getState().isProfileFresh('u1')).toBe(true);
  });
});
