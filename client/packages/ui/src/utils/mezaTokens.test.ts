import { describe, expect, it } from 'vitest';
import {
  extractMentions,
  joinParts,
  splitTokens,
  type TokenNames,
} from './mezaTokens.ts';

const ID = '01HWXYZ26CHARABCDEFGHJKMNP';
const names: TokenNames = {
  user: (id) => (id === ID ? 'alice' : undefined),
  role: (id) => (id === ID ? 'mods' : undefined),
  channel: (id) => (id === ID ? 'my_chan_1' : undefined),
};
const nobody: TokenNames = {
  user: () => undefined,
  role: () => undefined,
  channel: () => undefined,
};

describe('splitTokens', () => {
  it('finds every token the composer writes', () => {
    expect(
      splitTokens(
        `a <@${ID}><@&${ID}> <#${ID}> @everyone <:wave:e1><a:hop:e2>`,
      ),
    ).toEqual([
      'a ',
      { type: 'user', id: ID },
      { type: 'role', id: ID },
      ' ',
      { type: 'channel', id: ID },
      ' ',
      { type: 'everyone' },
      ' ',
      { type: 'emoji', id: 'e1', name: 'wave', animated: false },
      { type: 'emoji', id: 'e2', name: 'hop', animated: true },
    ]);
  });

  it('leaves malformed tokens as text', () => {
    for (const text of [
      '<#short>',
      `<#${ID.toLowerCase()}>`,
      `<#${ID}X>`,
      `<# ${ID}>`,
      `<#&${ID}>`,
      '@everyoneelse',
      '#general',
    ]) {
      expect(splitTokens(text)).toEqual([text]);
    }
  });

  it('gives nothing for empty text', () => {
    expect(splitTokens('')).toEqual([]);
  });
});

describe('joinParts', () => {
  const text = `<@${ID}> <@&${ID}> <#${ID}> @everyone <a:hop:e2>`;

  it('uses current names', () => {
    expect(joinParts(splitTokens(text), names)).toBe(
      '@alice @mods #my_chan_1 @everyone :hop:',
    );
  });

  it('falls back without showing any of the id', () => {
    const out = joinParts(splitTokens(text), nobody);
    expect(out).toBe('@unknown @unknown role #unknown @everyone :hop:');
    expect(out).not.toContain(ID.slice(0, 8));
  });
});

const USER_A = '01HWXYZ0000000000000000USA';
const USER_B = '01HWXYZ0000000000000000USB';
const ROLE = '01HWXYZ0000000000000000RLE';

describe('extractMentions', () => {
  it('finds users, roles and @everyone, each once', () => {
    expect(
      extractMentions(
        `<@${USER_A}> <@${USER_B}> <@${USER_A}> <@&${ROLE}> <@&${ROLE}> @everyone`,
      ),
    ).toEqual({
      mentionedUserIds: [USER_A, USER_B],
      mentionedRoleIds: [ROLE],
      mentionEveryone: true,
    });
  });

  it('finds nothing in text without mentions', () => {
    expect(extractMentions('hi @someone, see <#01HWXYZ>')).toEqual({
      mentionedUserIds: [],
      mentionedRoleIds: [],
      mentionEveryone: false,
    });
  });
});
