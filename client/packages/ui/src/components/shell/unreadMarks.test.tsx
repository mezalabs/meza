import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RailUnreadMark, UnreadMark } from './sidebarPrimitives.tsx';

const label = (html: string) => html.match(/aria-label="([^"]*)"/)?.[1];
const text = (html: string) => html.replace(/<[^>]+>/g, '');

describe.each([
  ['channel row', UnreadMark],
  [
    'server icon',
    (p: { unread: boolean; mentions: number }) => (
      <RailUnreadMark id="m" {...p} />
    ),
  ],
])('unread mark on a %s', (_, Mark) => {
  const render = (unread: boolean, mentions: number) =>
    renderToStaticMarkup(<Mark unread={unread} mentions={mentions} />);

  it('is the number of mentions when there are any', () => {
    expect(label(render(true, 1))).toBe('1 mention');
    expect(label(render(true, 3))).toBe('3 mentions');
    expect(text(render(true, 3))).toBe('3');
  });

  it('is nothing when all is read', () => {
    expect(render(false, 0)).toBe('');
  });
});

it('a channel row only says unread messages to screen readers', () => {
  const html = renderToStaticMarkup(<UnreadMark unread mentions={0} />);
  expect(html).toBe('<span class="sr-only">Unread messages</span>');
});

describe('a server icon', () => {
  const rail = (mentions: number) =>
    renderToStaticMarkup(<RailUnreadMark id="m" unread mentions={mentions} />);

  it('marks unread messages with the mention badge, a dot for the number', () => {
    const html = rail(0);
    expect(label(html)).toBe('Unread messages');
    expect(text(html)).toBe('');
    const badge = (h: string) => h.match(/class="([^"]*)"/)?.[1];
    expect(badge(html)).toBe(badge(rail(1)));
  });

  it('has room for two digits', () => {
    expect(text(rail(120))).toBe('99+');
    expect(label(rail(120))).toBe('120 mentions');
  });
});
