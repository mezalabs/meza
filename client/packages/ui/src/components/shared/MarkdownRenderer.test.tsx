import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownRenderer } from './MarkdownRenderer.tsx';

const ID = '01HWXYZ26CHARABCDEFGHJKMNP';

function render(content: string): string {
  return renderToStaticMarkup(<MarkdownRenderer content={content} />);
}

/** What is left of a message's HTML without its hidden spoilers. */
function visible(content: string): string {
  let html = render(content);
  for (;;) {
    const start = html.indexOf('<span inert="">');
    if (start < 0) return html;
    let depth = 0;
    let end = start;
    for (const tag of html.slice(start).matchAll(/<(\/?)span\b[^>]*>/g)) {
      depth += tag[1] ? -1 : 1;
      end = start + tag.index + tag[0].length;
      if (depth === 0) break;
    }
    html = html.slice(0, start) + html.slice(end);
  }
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

  it('renders no <button>, which links do not work inside', () => {
    expect(render('||[a](https://x.test)||')).not.toContain('<button');
  });
});
