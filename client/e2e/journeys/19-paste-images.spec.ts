/**
 * Journey 19: Pasting images
 *
 * An image copied in a browser, an image file copied in a file manager, in
 * every format a browser can show, attaches to the message as the paperclip
 * would, and the other side decrypts and shows it. An image copied in
 * Chromium once did nothing at all: its clipboard holds HTML (a bare <img>)
 * beside the PNG, and any HTML read as rich text.
 *
 * Depends on the actors setup project (alice and bob are in Test Server).
 */

import * as fs from 'node:fs';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import {
  ANIMATED_GIF,
  ANIMATED_WEBP,
  AVIF,
  copyImageLikeChromium,
  HEIC,
  pasteFiles,
  STILL_WEBP,
  SVG,
} from '../pages/Paste';
import { createContext } from './helpers';

const SERVER = 'Test Server';

test('Journey 19: Pasting images', async ({ browser }) => {
  test.setTimeout(150_000);
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
    { permissions: ['clipboard-read', 'clipboard-write'] },
  );
  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  try {
    const bob = new ChannelPage(bobPage);
    const alice = new ChannelPage(alicePage);
    const id = Date.now();
    const drafts = bobPage.getByRole('list', { name: 'Attachments' });
    await bob.goto(SERVER, 'general');
    await expect(bobPage.getByTitle('Attach files')).toBeEnabled();
    await bob.waitForEncryption();

    await test.step('an image copied in Chromium attaches, through the real clipboard', async () => {
      await copyImageLikeChromium(bobPage);
      await bob.composer.click();
      await bob.composer.press('ControlOrMeta+v');
      await expect(drafts.locator('img')).toHaveCount(1);
      // Nothing of the HTML lands in the message box.
      await expect(bob.composer).toHaveText('');
      await bob.composer.fill(`copied image ${id}`);
      await bob.composer.press('Enter');
      await expect(
        bob.messageList.getByText(`copied image ${id}`),
      ).toBeVisible();
      await expect(drafts).toHaveCount(0);
    });

    await test.step('rich text with a picture of itself stays text', async () => {
      await copyImageLikeChromium(
        bobPage,
        `<table><tr><td>totals ${id}</td></tr></table>`,
      );
      await bob.composer.click();
      await bob.composer.press('ControlOrMeta+v');
      await expect(bob.composer).toContainText(`totals ${id}`);
      await expect(drafts).toHaveCount(0);
      await bob.composer.fill('');
    });

    const images = [
      {
        name: `still-${id}.webp`,
        type: 'image/webp',
        base64: STILL_WEBP,
        width: 64,
      },
      {
        name: `animated-${id}.webp`,
        type: 'image/webp',
        base64: ANIMATED_WEBP,
        width: 32,
      },
      {
        name: `animated-${id}.gif`,
        type: 'image/gif',
        base64: ANIMATED_GIF,
        width: 32,
      },
      { name: `photo-${id}.avif`, type: 'image/avif', base64: AVIF, width: 64 },
      {
        name: `drawing-${id}.svg`,
        type: 'image/svg+xml',
        base64: SVG,
        width: 40,
      },
    ];
    const heic = {
      name: `iphone-${id}.heic`,
      type: 'image/heic',
      base64: HEIC,
    };

    await test.step('image files copied in a file manager attach, several at once', async () => {
      await pasteFiles(bob.composer, [...images, heic]);
      await expect(drafts.getByRole('listitem')).toHaveCount(6);
      await bob.composer.fill(`pasted files ${id}`);
      await bob.composer.press('Enter');
      await expect(
        bob.messageList.getByText(`pasted files ${id}`),
      ).toBeVisible();
    });

    await test.step('the other side decrypts and shows each image', async () => {
      await alice.goto(SERVER, 'general');
      for (const image of images) {
        const img = alice.messageList.getByRole('img', { name: image.name });
        await expect(img, image.name).toBeVisible({ timeout: 30_000 });
        await expect
          .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth), {
            message: image.name,
          })
          .toBe(image.width);
      }
      // Chromium can't decode HEIC: it goes as a file card, to download.
      await expect(
        alice.messageList.getByRole('button', { name: heic.name }),
      ).toBeVisible();
      await expect(
        alice.messageList.getByRole('img', { name: heic.name }),
      ).toHaveCount(0);
    });

    await test.step('a GIF arrives byte for byte, animation and all', async () => {
      const gif = images[2];
      await alice.messageList
        .getByRole('button', { name: `View ${gif.name} in image viewer` })
        .click();
      const download = alicePage.waitForEvent('download');
      await alicePage
        .getByRole('button', { name: `Download ${gif.name}`, exact: true })
        .click();
      const saved = fs.readFileSync(await (await download).path());
      expect(saved.equals(Buffer.from(gif.base64, 'base64'))).toBe(true);
      await alicePage.keyboard.press('Escape');
    });

    await test.step('a file pasted while editing says it can’t be added', async () => {
      const text = `to edit ${id}`;
      await bob.sendMessage(text);
      await bob.clickEdit(text);
      const editArea = bob.messageList.getByRole('textbox', {
        name: /edit message/i,
      });
      await expect(editArea).toBeVisible();
      await pasteFiles(editArea, [images[0]]);
      await expect(
        bobPage.getByText('Files can’t be added to a message you’re editing.'),
      ).toBeVisible();
      await expect(editArea).toHaveText(text);
      await editArea.press('Escape');
    });
  } finally {
    await bobCtx.close();
    await aliceCtx.close();
  }
});
