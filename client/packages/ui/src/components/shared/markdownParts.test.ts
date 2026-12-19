import { describe, expect, it } from 'vitest';
import { joinParts } from '../../utils/mezaTokens.ts';
import { markdownParts } from './markdownParts.ts';

const ID = '01HWXYZ26CHARABCDEFGHJKMNP';

function preview(markdown: string): string {
  return joinParts(markdownParts(markdown), {
    user: () => 'alice',
    role: () => 'mods',
    channel: () => 'my_chan_1',
  });
}

describe('markdownParts', () => {
  it('strips basic markdown formatting', () => {
    expect(preview('**bold** [link](https://x.test) text')).toBe(
      'bold link text',
    );
  });

  it('adds no markdown escapes', () => {
    expect(preview('#general and my_chan_x [ok] 1*2')).toBe(
      '#general and my_chan_x [ok] 1*2',
    );
  });

  it('puts names in for tokens, also inside formatting', () => {
    expect(preview(`**<#${ID}>** <@${ID}> <@&${ID}> <:wave:e1>`)).toBe(
      '#my_chan_1 @alice @mods :wave:',
    );
  });

  it('leaves tokens in code spans as written, and drops code blocks', () => {
    expect(preview(`\`<#${ID}>\``)).toBe(`<#${ID}>`);
    expect(preview(`a\n\n\`\`\`\n<#${ID}>\n\`\`\`\n\nb`)).toBe('a\n\nb');
  });

  it('separates blocks', () => {
    expect(preview('one\n\n> two\n\n- three\n- four')).toBe(
      'one\n\ntwo\n\nthree\n\nfour',
    );
  });

  it('replaces spoilers, with any token in them', () => {
    expect(preview('before ||hidden|| after')).toBe('before [spoiler] after');
    expect(preview('||one|| and ||two||')).toBe('[spoiler] and [spoiler]');
    expect(preview('||**bold** text||')).toBe('[spoiler]');
    expect(preview(`||see <#${ID}>||`)).toBe('[spoiler]');
  });

  it('replaces what the message hides, and nothing else', () => {
    expect(preview('**||a** b|| c')).toBe('[spoiler] c');
    expect(preview('\\|\\|escaped\\|\\|')).toBe('[spoiler]');
    expect(preview('||https://x.test|| c')).toBe('[spoiler] c');
    expect(preview('![||alt||](https://x.test)')).toBe('[spoiler]');
    expect(preview('`||code||`')).toBe('||code||');
    expect(preview('||a `||` b||')).toBe('[spoiler]');
  });

  it('does not replace unclosed or empty spoilers', () => {
    expect(preview('||unclosed')).toBe('||unclosed');
    expect(preview('||||')).toBe('||||');
  });

  it('replaces a spoiler over several lines or blocks', () => {
    expect(preview('a ||line1\nline2|| b')).toBe('a [spoiler] b');
    expect(preview('a ||one\n\n- two\n\n> three|| b')).toBe(
      'a \n\n[spoiler]\n\n b',
    );
    expect(preview('||\n```\ncode\n```\n||')).toBe('[spoiler]');
  });
});
