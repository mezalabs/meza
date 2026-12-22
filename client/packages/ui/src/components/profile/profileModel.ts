import type {
  ConnectionPlatform,
  StoredUser,
  StoredUserConnection,
  updateProfile,
} from '@meza/core';
import { utf8Length } from '../../utils/utf8Length.ts';

/**
 * The server's limits (server/cmd/auth/service.go UpdateProfile). It counts
 * text in UTF-8 bytes, so an emoji takes four of a display name's 32.
 */
export const PROFILE_LIMITS = {
  displayName: 32,
  pronouns: 50,
  bio: 1000,
  connections: 10,
  connectionLabel: 50,
  connectionUrl: 2048,
} as const;

/** What the profile editor holds until Save. */
export interface ProfileDraft {
  displayName: string;
  pronouns: string;
  bio: string;
  avatarUrl: string;
  bannerUrl: string;
  themeColorPrimary: string;
  themeColorSecondary: string;
  connections: StoredUserConnection[];
}

export function draftFromProfile(p: StoredUser): ProfileDraft {
  return {
    displayName: p.displayName || p.username,
    pronouns: p.pronouns || '',
    bio: p.bio || '',
    avatarUrl: p.avatarUrl || '',
    bannerUrl: p.bannerUrl || '',
    themeColorPrimary: p.themeColorPrimary || '',
    themeColorSecondary: p.themeColorSecondary || '',
    connections: (p.connections ?? []).map((c) => ({ ...c })),
  };
}

/** The draft laid over the saved profile, for the live preview. */
export function previewProfile(p: StoredUser, d: ProfileDraft): StoredUser {
  return {
    ...p,
    displayName: d.displayName.trim(),
    pronouns: d.pronouns.trim(),
    bio: d.bio.trim(),
    avatarUrl: d.avatarUrl,
    bannerUrl: d.bannerUrl,
    themeColorPrimary: d.themeColorPrimary,
    themeColorSecondary: d.themeColorSecondary,
    connections: d.connections,
  };
}

export type DraftErrors = Partial<
  Record<'displayName' | 'pronouns' | 'bio' | 'connections', string>
>;

// Control characters, as the server's nickname check: newlines are only
// allowed in the bio.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above, minus \n
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

/** As the server checks it: a lowercase http(s):// prefix, then a parsable URL. */
function isHttpUrl(text: string): boolean {
  if (!text.startsWith('https://') && !text.startsWith('http://')) return false;
  try {
    new URL(text);
    return true;
  } catch {
    return false;
  }
}

/** Problems Save would hit, field by field. Empty when the draft can be saved. */
export function validateDraft(d: ProfileDraft): DraftErrors {
  const errors: DraftErrors = {};
  const name = d.displayName.trim();
  if (!name) errors.displayName = 'Your profile needs a display name.';
  else if (utf8Length(name) > PROFILE_LIMITS.displayName)
    errors.displayName = 'That name is too long.';
  else if (CONTROL.test(name))
    errors.displayName =
      'Names can’t contain line breaks or control characters.';

  const pronouns = d.pronouns.trim();
  if (utf8Length(pronouns) > PROFILE_LIMITS.pronouns)
    errors.pronouns = 'Pronouns are too long.';
  else if (CONTROL.test(pronouns))
    errors.pronouns = 'Pronouns can’t contain line breaks.';

  const bio = d.bio.trim();
  if (utf8Length(bio) > PROFILE_LIMITS.bio)
    errors.bio = 'Your bio is too long.';
  else if (CONTROL_EXCEPT_NEWLINE.test(bio))
    errors.bio = 'Your bio contains characters that can’t be saved.';

  if (d.connections.length > PROFILE_LIMITS.connections) {
    errors.connections = `You can add up to ${PROFILE_LIMITS.connections} links.`;
  } else {
    // Checked as sent: trimmed, and counted in UTF-8 bytes like the server.
    for (const c of d.connections) {
      const url = c.url.trim();
      if (!isHttpUrl(url)) {
        errors.connections =
          'Each link needs a web address starting with https://.';
        break;
      }
      if (utf8Length(url) > PROFILE_LIMITS.connectionUrl) {
        errors.connections = 'One of the links is too long.';
        break;
      }
      if (utf8Length(c.label.trim()) > PROFILE_LIMITS.connectionLabel) {
        errors.connections = 'One of the link labels is too long.';
        break;
      }
    }
  }
  return errors;
}

export type ProfileUpdate = Parameters<typeof updateProfile>[0];

function connectionsEqual(
  a: readonly StoredUserConnection[],
  b: readonly StoredUserConnection[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (c, i) =>
        c.platform === b[i]?.platform &&
        c.url === b[i]?.url &&
        c.label === b[i]?.label,
    )
  );
}

/**
 * The UpdateProfile request that turns `saved` into `draft`, or null when
 * nothing changed. Text is trimmed; "" clears an image or a colour.
 */
export function draftChanges(
  saved: StoredUser,
  draft: ProfileDraft,
): ProfileUpdate | null {
  const base = draftFromProfile(saved);
  const out: ProfileUpdate = {};
  const name = draft.displayName.trim();
  if (name !== base.displayName) out.displayName = name;
  const pronouns = draft.pronouns.trim();
  if (pronouns !== base.pronouns) out.pronouns = pronouns;
  const bio = draft.bio.trim();
  if (bio !== base.bio) out.bio = bio;
  if (draft.avatarUrl !== base.avatarUrl) out.avatarUrl = draft.avatarUrl;
  if (draft.bannerUrl !== base.bannerUrl) out.bannerUrl = draft.bannerUrl;
  if (draft.themeColorPrimary !== base.themeColorPrimary)
    out.themeColorPrimary = draft.themeColorPrimary;
  if (draft.themeColorSecondary !== base.themeColorSecondary)
    out.themeColorSecondary = draft.themeColorSecondary;
  const connections = draft.connections.map((c) => ({
    platform: c.platform as ConnectionPlatform,
    url: c.url.trim(),
    label: c.label.trim(),
  }));
  if (!connectionsEqual(connections, base.connections)) {
    if (connections.length === 0) out.clearConnections = true;
    else out.connections = connections;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The edits left once a save of `sent` lands: those made while it was in
 * flight. A field whose value is still the one sent is dropped, as the saved
 * profile now holds it.
 */
export function editsAfterSave(
  current: Partial<ProfileDraft>,
  sent: Partial<ProfileDraft>,
): Partial<ProfileDraft> {
  return Object.fromEntries(
    Object.entries(current).filter(
      ([key, value]) => value !== sent[key as keyof ProfileDraft],
    ),
  );
}

/** The banner's CSS background when there is no image: colours, or none. */
export function bannerGradient(
  p: Pick<StoredUser, 'themeColorPrimary' | 'themeColorSecondary'>,
): string | undefined {
  if (!p.themeColorPrimary) return undefined;
  const second = p.themeColorSecondary || p.themeColorPrimary;
  return `linear-gradient(135deg, #${p.themeColorPrimary}, #${second})`;
}

/** "December 21, 2026", or undefined for a missing or unreadable date. */
export function formatProfileDate(
  value: string | Date | undefined,
): string | undefined {
  if (!value) return undefined;
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime()) || date.getTime() <= 0) return undefined;
  return date.toLocaleDateString(undefined, {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

/**
 * The name a profile leads with: the server nickname where there is one,
 * else the display name, else the username. `secondary` is the display name
 * when a nickname replaced it, so the card can still say who this is.
 */
export function profileNames(
  p: Pick<StoredUser, 'displayName' | 'username'>,
  nickname?: string,
): { primary: string; secondary?: string } {
  const display = p.displayName || p.username;
  if (nickname && nickname !== display) {
    return { primary: nickname, secondary: display };
  }
  return { primary: display };
}
