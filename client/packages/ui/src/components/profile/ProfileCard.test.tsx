import type { StoredUser } from '@meza/core';
import { useMemberStore, useServerStore } from '@meza/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { ProfileCardBody } from './ProfileCard.tsx';

function profile(overrides: Partial<StoredUser> = {}): StoredUser {
  return {
    id: 'u1',
    username: 'crobhu',
    displayName: 'Crob',
    avatarUrl: '',
    emojiScale: 1,
    bio: 'Streaming **most** nights',
    pronouns: 'he/him',
    bannerUrl: '',
    themeColorPrimary: 'e11d48',
    themeColorSecondary: '7c3aed',
    simpleMode: false,
    dmPrivacy: '',
    friendRequestPrivacy: '',
    profilePrivacy: '',
    connections: [],
    createdAt: '2026-12-01T12:00:00.000Z',
    ...overrides,
  };
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ');

// Rendered to a string, a store answers with its initial state (zustand's
// server snapshot), so that is what a test sets, and puts back after.
const restore: (() => void)[] = [];
function withState<S extends object>(
  store: { getInitialState: () => S },
  patch: Partial<S>,
) {
  const initial = store.getInitialState();
  const saved = { ...initial };
  Object.assign(initial, patch);
  restore.push(() => Object.assign(initial, saved));
}

afterEach(() => {
  for (const undo of restore.splice(0)) undo();
});

describe('ProfileCardBody', () => {
  it('shows the bio, pronouns, username and when they joined Meza', () => {
    const html = renderToStaticMarkup(
      <ProfileCardBody profile={profile()} userId="u1" />,
    );
    expect(text(html)).toContain('Crob');
    expect(text(html)).toContain('@crobhu');
    expect(text(html)).toContain('he/him');
    expect(html).toContain('<strong>most</strong>');
    expect(text(html)).toMatch(/Meza\s+December 1, 2026/);
    expect(html).toContain('linear-gradient(135deg, #e11d48, #7c3aed)');
  });

  it('shows the banner image over the colours', () => {
    const html = renderToStaticMarkup(
      <ProfileCardBody
        profile={profile({ bannerUrl: 'https://x/b.png' })}
        userId="u1"
      />,
    );
    expect(html).toContain('src="https://x/b.png"');
    expect(html).not.toContain('linear-gradient');
  });

  it('leads with the server nickname and shows when they joined it', () => {
    withState(useServerStore, {
      servers: { s1: { id: 's1', name: 'the hub' } as never },
    });
    withState(useMemberStore, {
      byServer: {
        s1: [
          {
            userId: 'u1',
            serverId: 's1',
            roleIds: [],
            nickname: 'Captain',
            joinedAt: { seconds: BigInt(Date.UTC(2026, 11, 5, 12) / 1000) },
          } as never,
        ],
      },
    });
    const html = renderToStaticMarkup(
      <ProfileCardBody profile={profile()} userId="u1" serverId="s1" />,
    );
    const name = html.match(/data-testid="profile-name"[^>]*>([^<]*)</)?.[1];
    expect(name).toBe('Captain');
    expect(text(html)).toContain('Crob');
    expect(text(html)).toMatch(/the hub\s+December 5, 2026/);
  });

  it('says the rest is private when the profile is limited', () => {
    const html = renderToStaticMarkup(
      <ProfileCardBody
        profile={profile({ bio: '', createdAt: '', profileLimited: true })}
        userId="u1"
      />,
    );
    expect(text(html)).toContain('The rest of this profile is private.');
    expect(text(html)).not.toContain('Member since');
  });
});
