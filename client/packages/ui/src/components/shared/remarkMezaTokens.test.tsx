import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { type Components } from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { MEZA_SANITIZE_SCHEMA } from './markdownSanitizeSchema.ts';
import { remarkMezaSpoiler } from './remarkMezaSpoiler.ts';
import { remarkMezaTokens } from './remarkMezaTokens.ts';

const ID = '01HWXYZ26CHARABCDEFGHJKMNP';

const components = {
  'meza-mention': (p: { mentionType: string; mentionId: string }) => (
    <i>{`${p.mentionType}:${p.mentionId}`}</i>
  ),
  'meza-emoji': (p: { emojiName: string; emojiId: string }) => (
    <i>{`emoji:${p.emojiName}:${p.emojiId}`}</i>
  ),
  'meza-spoiler': (p: { children: React.ReactNode }) => <u>{p.children}</u>,
} as unknown as Components;

/** The custom elements as they reach React: past the sanitizer, in order. */
function render(content: string): string {
  return renderToStaticMarkup(
    <Markdown
      remarkPlugins={[remarkGfm, remarkMezaSpoiler, remarkMezaTokens]}
      rehypePlugins={[[rehypeSanitize, MEZA_SANITIZE_SCHEMA]]}
      components={components}
    >
      {content}
    </Markdown>,
  );
}

describe('remarkMezaTokens', () => {
  it('renders a channel link', () => {
    expect(render(`see <#${ID}>!`)).toBe(`<p>see <i>channel:${ID}</i>!</p>`);
  });

  it('renders the other tokens', () => {
    expect(render(`<@${ID}><@&${ID}>@everyone<:wave:e1>`)).toBe(
      `<p><i>user:${ID}</i><i>role:${ID}</i><i>everyone:</i><i>emoji:wave:e1</i></p>`,
    );
  });

  it('renders inside formatting', () => {
    expect(render(`**<#${ID}>**`)).toBe(
      `<p><strong><i>channel:${ID}</i></strong></p>`,
    );
  });

  it('keeps underscores in emoji names, next to real emphasis', () => {
    expect(render('<:_a_:e1> <a:__b:e2> _x_ <:c_:e3>')).toBe(
      '<p><i>emoji:_a_:e1</i> <i>emoji:__b:e2</i> <em>x</em> <i>emoji:c_:e3</i></p>',
    );
    // Not an emoji: parsed as usual, code span and link included.
    expect(render('<:_a_> `<:_a_:e1>` <https://x.test>')).toBe(
      '<p>&lt;:<em>a</em>&gt; <code>&lt;:_a_:e1&gt;</code> <a href="https://x.test">https://x.test</a></p>',
    );
  });

  it('leaves code spans and code blocks alone', () => {
    for (const code of [`\`<#${ID}>\``, `\`\`\`\n<#${ID}> <@${ID}>\n\`\`\``]) {
      const html = render(code);
      expect(html).toContain(`&lt;#${ID}&gt;`);
      expect(html).not.toContain('<i>');
    }
  });

  it('keeps a spoiler with a token in it hidden', () => {
    expect(render(`||see <#${ID}> now||`)).toBe(
      `<p><u>see <i>channel:${ID}</i> now</u></p>`,
    );
  });
});
