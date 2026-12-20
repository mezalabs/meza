import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WebhookMessage } from './WebhookMessage.tsx';

const signed = (name: string) =>
  `/media/ext/image/${'a'.repeat(43)}/${btoa(`https://tracker.test/${name}`).replace(/=/g, '')}`;

function render(avatar_url?: string, icon_url?: string): string {
  const content = {
    webhook_id: 'w',
    webhook_name: 'Deploys',
    avatar_url,
    embeds: [{ title: 'Deployed', author: { name: 'Octo', icon_url } }],
  };
  return renderToStaticMarkup(
    <WebhookMessage
      encryptedContent={new TextEncoder().encode(JSON.stringify(content))}
      serverId={undefined}
    />,
  );
}

const images = (html: string) =>
  [...html.matchAll(/<img[^>]* src="([^"]*)"/g)].map((m) => m[1]);

describe('WebhookMessage images', () => {
  it('loads signed images from the media service', () => {
    const [avatar, icon] = [signed('a.png'), signed('icon')];
    expect(images(render(avatar, icon))).toEqual([avatar, icon]);
  });

  it("never loads an image from the sender's host", () => {
    const html = render(
      'https://tracker.test/a.png',
      'https://tracker.test/i.png',
    );
    expect(html).not.toContain('tracker.test');
    expect(images(html)).toEqual([]);
    // Initials stand in for both.
    expect(html).toMatch(/>D<\/div>/);
    expect(html).toMatch(/>O<\/span>/);
  });
});
