import type { MessageMentions } from '@meza/core';

/**
 * The inline tokens a message carries in its wire text: what the composer
 * writes for a mention, a channel link or a custom emoji. Everything that
 * reads them (the composer, the message renderer, plain-text previews) goes
 * through splitTokens, so a token is known everywhere or nowhere.
 */
export type MezaToken =
  | { type: 'user' | 'role' | 'channel'; id: string }
  | { type: 'everyone' }
  | { type: 'emoji'; id: string; name: string; animated: boolean };

/** A run of plain text, or a token. */
export type TextPart = string | MezaToken;

/**
 * In order: `<@ULID>`, `<@&ULID>` and `<#ULID>` (sigil, id), `@everyone`,
 * `<:name:id>` and `<a:name:id>` (animated, name, id).
 */
const TOKEN_RE =
  /<(@&?|#)([A-Z0-9]{26})>|@everyone\b|<(a?):([a-z0-9_]{2,32}):([a-zA-Z0-9]+)>/g;

const SIGIL_TYPES = { '@': 'user', '@&': 'role', '#': 'channel' } as const;

/** Splits text into its tokens and the non-empty runs of text around them. */
export function splitTokens(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN_RE)) {
    const [full, sigil, id, animated, name, emojiId] = match;
    if (match.index > last) parts.push(text.slice(last, match.index));
    if (sigil) {
      parts.push({ type: SIGIL_TYPES[sigil as keyof typeof SIGIL_TYPES], id });
    } else if (name) {
      parts.push({ type: 'emoji', id: emojiId, name, animated: !!animated });
    } else {
      parts.push({ type: 'everyone' });
    }
    last = match.index + full.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Current names by id; undefined for what the reader can't see or is gone. */
export interface TokenNames {
  user: (id: string) => string | undefined;
  role: (id: string) => string | undefined;
  channel: (id: string) => string | undefined;
}

export const UNKNOWN_USER = 'unknown';
export const UNKNOWN_ROLE = 'unknown role';
export const UNKNOWN_CHANNEL = 'unknown';

/** A token as plain text: a name or a neutral fallback, never the id. */
function tokenLabel(token: MezaToken, names: TokenNames): string {
  switch (token.type) {
    case 'user':
      return `@${names.user(token.id) || UNKNOWN_USER}`;
    case 'role':
      return `@${names.role(token.id) || UNKNOWN_ROLE}`;
    case 'channel':
      return `#${names.channel(token.id) || UNKNOWN_CHANNEL}`;
    case 'everyone':
      return '@everyone';
    case 'emoji':
      return `:${token.name}:`;
  }
}

/** Parts from splitTokens or markdownParts, as one plain string. */
export function joinParts(
  parts: readonly TextPart[],
  names: TokenNames,
): string {
  return parts
    .map((p) => (typeof p === 'string' ? p : tokenLabel(p, names)))
    .join('');
}

/**
 * Who a message mentions, from its wire text. The server only sees
 * ciphertext, so every send and edit has to tell it.
 */
export function extractMentions(text: string): MessageMentions {
  const tokens = splitTokens(text).filter((p) => typeof p !== 'string');
  const idsOf = (type: 'user' | 'role') => [
    ...new Set(tokens.flatMap((t) => (t.type === type ? [t.id] : []))),
  ];
  return {
    mentionedUserIds: idsOf('user'),
    mentionedRoleIds: idsOf('role'),
    mentionEveryone: tokens.some((t) => t.type === 'everyone'),
  };
}
