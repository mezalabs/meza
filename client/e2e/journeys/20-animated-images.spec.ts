/**
 * Journey 20: Animated images play inline
 *
 * An animated GIF or WebP plays in the message list, as in the viewer: on
 * screen, the whole file is decrypted and shown over the still thumbnail.
 * Still images stay as they were, so does everything under reduced motion,
 * and an animated image that scrolls away stops and lets its file go.
 *
 * Depends on the actors setup project (alice and bob are in Test Server).
 */

import type { Locator } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { dropOn, RED_PNG } from '../pages/FileDrop';
import { createContext } from './helpers';

const SERVER = 'Test Server';

// A 3-frame 32×32 GIF and WebP, and a still GIF (ImageMagick).
const ANIMATED_GIF =
  'R0lGODlhIAAgAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAIAAgAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAgAAAAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAAP8AAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQA7';
const STILL_GIF =
  'R0lGODlhEAAQAPAAAP8AAAAAACH5BAAAAAAALAAAAAAQABAAAAIOhI+py+0Po5y02ouzPgUAOw==';
const ANIMATED_WEBP =
  'UklGRrQAAABXRUJQVlA4WAoAAAACAAAAHwAAHwAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAAJWUDhMDwAAAC8fwAcABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAABWUDhMDwAAAC8fwAcAB1DAiP4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAABWUDhMDwAAAC8fwAcABxDR//4HIqL/AQA=';

/** Where an image's tile shows its playing copy, if it plays. */
function playback(channel: ChannelPage, name: string): Locator {
  return channel.messageList
    .getByRole('button', { name: `View ${name} in image viewer` })
    .getByTestId('inline-playback');
}

/** How many bytes the playing copy's blob holds. */
function playingBytes(layer: Locator): Promise<number> {
  return layer.evaluate(async (img: HTMLImageElement) => {
    const res = await fetch(img.src);
    return (await res.arrayBuffer()).byteLength;
  });
}

test('Journey 20: Animated images play inline', async ({ browser }) => {
  test.setTimeout(150_000);
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );
  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
    { viewport: { width: 1000, height: 600 } },
  );
  const { context: calmCtx, page: calmPage } = await createContext(
    browser,
    'alice',
    { reducedMotion: 'reduce' },
  );
  try {
    const bob = new ChannelPage(bobPage);
    const alice = new ChannelPage(alicePage);
    const calm = new ChannelPage(calmPage);
    const id = Date.now();
    const files = {
      gif: {
        name: `dancing-${id}.gif`,
        type: 'image/gif',
        base64: ANIMATED_GIF,
      },
      webp: {
        name: `spinning-${id}.webp`,
        type: 'image/webp',
        base64: ANIMATED_WEBP,
      },
      stillGif: {
        name: `still-${id}.gif`,
        type: 'image/gif',
        base64: STILL_GIF,
      },
      png: {
        name: `photo-${id}.png`,
        type: 'image/png',
        base64: RED_PNG,
      },
    };
    const caption = `animated ${id}`;

    await test.step('bob sends two animated images and two still ones', async () => {
      await bob.goto(SERVER, 'general');
      await expect(bobPage.getByTitle('Attach files')).toBeEnabled();
      await dropOn(
        bob.messageList,
        Object.values(files).map(({ name, type, base64 }) => ({
          file: name,
          type,
          base64,
        })),
      );
      await expect(
        bobPage
          .getByRole('list', { name: 'Attachments' })
          .getByRole('listitem'),
      ).toHaveCount(4);
      await bob.composer.fill(caption);
      await bob.composer.press('Enter');
      await expect(bob.messageList.getByText(caption)).toBeVisible();
    });

    await test.step('the animated ones play for bob, from his own copy', async () => {
      await expect(playback(bob, files.gif.name)).toBeVisible({
        timeout: 30_000,
      });
      await expect(playback(bob, files.webp.name)).toBeVisible();
    });

    await test.step('alice sees them play, whole files; the stills stay still', async () => {
      await alice.goto(SERVER, 'general');
      const gif = playback(alice, files.gif.name);
      const webp = playback(alice, files.webp.name);
      await expect(gif).toBeVisible({ timeout: 30_000 });
      await expect(webp).toBeVisible();
      // The still thumbnail under it is hidden, so it can't show through
      // transparent frames.
      await expect(
        alice.messageList.getByRole('img', {
          name: files.gif.name,
          includeHidden: true,
        }),
      ).toBeHidden();
      // The decrypted file itself, every frame, not the thumbnail.
      expect(await playingBytes(gif)).toBe(
        Buffer.from(ANIMATED_GIF, 'base64').length,
      );
      expect(await playingBytes(webp)).toBe(
        Buffer.from(ANIMATED_WEBP, 'base64').length,
      );
      await expect(
        alice.messageList.getByRole('img', { name: files.png.name }),
      ).toBeVisible();
      await expect(playback(alice, files.png.name)).toHaveCount(0);
      await expect(playback(alice, files.stillGif.name)).toHaveCount(0);
    });

    await test.step('scrolled away, it stops; back on screen, it plays again', async () => {
      for (let i = 0; i < 8; i++)
        await bob.sendMessage(`filler ${i} ${id}\n.\n.\n.\n.\n.`);
      await expect(alice.messageList.getByText(`filler 7 ${id}`)).toBeVisible();
      const tile = alice.messageList.getByRole('button', {
        name: `View ${files.gif.name} in image viewer`,
      });
      await expect(tile).not.toBeInViewport();
      await expect(playback(alice, files.gif.name)).toHaveCount(0);
      await tile.scrollIntoViewIfNeeded();
      await expect(playback(alice, files.gif.name)).toBeVisible();
    });

    await test.step('under reduced motion they stay still', async () => {
      await calm.goto(SERVER, 'general');
      // The tile is there before its thumbnail, which loads once near.
      await calm.messageList
        .getByRole('button', { name: `View ${files.gif.name} in image viewer` })
        .scrollIntoViewIfNeeded();
      await expect(
        calm.messageList.getByRole('img', { name: files.gif.name }),
      ).toBeVisible({ timeout: 30_000 });
      // Give a playing copy every chance to appear before saying it didn't.
      await calmPage.waitForTimeout(1500);
      await expect(playback(calm, files.gif.name)).toHaveCount(0);
      await expect(playback(calm, files.webp.name)).toHaveCount(0);
    });
  } finally {
    await bobCtx.close();
    await aliceCtx.close();
    await calmCtx.close();
  }
});
