import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownRenderer } from './MarkdownRenderer.tsx';

const ID = '01HWXYZ26CHARABCDEFGHJKMNP';

function render(content: string): string {
  return renderToStaticMarkup(<MarkdownRenderer content={content} />);
}

/** A message's HTML without what its one spoiler hides. */
function visible(content: string): string {
  const html = render(content);
  const start = html.search(/<(span|div) inert="">/);
  let depth = 0;
  for (const tag of html.slice(start).matchAll(/<(\/?)(?:span|div)\b[^>]*>/g)) {
    depth += tag[1] ? -1 : 1;
    if (depth === 0)
      return html.slice(0, start) + html.slice(start + tag.index);
  }
  return html;
}

describe('MarkdownRenderer spoilers', () => {
  it.each([
    '**SECRET**',
    '_SECRET_',
    '~~SECRET~~',
    '`SECRET`',
    '[SECRET](https://SECRET.test)',
    'https://x.test/SECRET',
    `<@${ID}>`,
    `<@&${ID}>`,
    `<#${ID}>`,
    '@everyone',
    '<:SECRET:e1>',
    '\u{1F600}',
    `SECRET **SECRET** <#${ID}> \`SECRET\` SECRET`,
  ])('keeps %s inert until revealed', (inside) => {
    const empty = visible('a ||x|| b');
    expect(empty).toContain('role="button"');
    expect(visible(`a ||${inside}|| b`)).toBe(empty);
  });

  it('keeps blocks inert until revealed', () => {
    const inside = `SECRET\n\n- SECRET <@${ID}>\n\n\`\`\`\nSECRET\n\`\`\`\n\nSECRET`;
    const html = render(`a ||${inside}|| b`);
    expect(html).toContain('<div inert="">');
    expect(visible(`a ||${inside}|| b`)).not.toContain('SECRET');
  });

  it('keeps line breaks in a message that is parsed again', () => {
    expect(render('a\nb ||https://x.test||\nc').match(/<br/g)).toHaveLength(2);
  });

  it('renders no <button>, which links do not work inside', () => {
    expect(render('||[a](https://x.test)||')).not.toContain('<button');
  });
});
