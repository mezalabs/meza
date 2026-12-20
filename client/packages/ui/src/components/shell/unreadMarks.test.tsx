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

  it('is a circle without a number for unread messages', () => {
    const html = render(true, 0);
    expect(label(html)).toBe('Unread messages');
    expect(text(html)).toBe('');
  });

  it('is the number of mentions when there are any', () => {
    expect(label(render(true, 1))).toBe('1 mention');
    expect(label(render(true, 3))).toBe('3 mentions');
    expect(text(render(true, 3))).toBe('3');
  });

  it('is nothing when all is read', () => {
    expect(render(false, 0)).toBe('');
  });
});

it('a server icon has room for two digits', () => {
  const html = renderToStaticMarkup(
    <RailUnreadMark id="m" unread mentions={120} />,
  );
  expect(text(html)).toBe('99+');
  expect(label(html)).toBe('120 mentions');
});
