/**
 * Journey 16: Typing on a phone
 *
 * A phone's keyboard types through the IME, never key by key, and Chromium
 * won't take its text at a caret just before a contenteditable=false element.
 * The composer's placeholder was one, right where ProseMirror puts the caret
 * in an empty composer: the keyboard showed, but nothing typed, notably once
 * the composer took focus back after sending a picture.
 *
 * Depends on the actors setup project (bob is in Test Server).
 */

import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { RED_PNG } from '../pages/FileDrop';
import { channelItem } from '../pages/Shell';
import { createContext } from './helpers';

test('Journey 16: Typing on a phone', async ({ browser }) => {
  test.setTimeout(90_000);

  const { context, page } = await createContext(browser, 'bob', {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const bob = new ChannelPage(page);
    const composer = bob.channelComposer('general');
    const send = page.getByRole('button', { name: 'Send message' });

    await test.step('the keyboard types in an empty composer', async () => {
      // A phone opens on the channel list, so not openApp, which waits for
      // the channel list and the messages side by side.
      await page.goto('/');
      await channelItem(page, 'general').click();
      await bob.waitForEncryption();
      await composer.tap();
      // What a keyboard's IME sends: text, with no key events to go by.
      await page.keyboard.insertText('typed on a phone');
      await expect(composer).toHaveText('typed on a phone');
      await send.tap();
      await bob.expectMessage('typed on a phone');
    });

    await test.step('and again once a picture is sent', async () => {
      const chooser = page.waitForEvent('filechooser');
      await page.getByTitle('Attach files').tap();
      await (await chooser).setFiles({
        name: 'picture.png',
        mimeType: 'image/png',
        buffer: Buffer.from(RED_PNG, 'base64'),
      });
      await send.tap();
      await expect(
        bob.messageList.locator('img[alt="picture.png"]'),
      ).toBeVisible({ timeout: 30_000 });
      // The composer takes focus back after the send, and the keyboard
      // comes up with it.
      await expect(composer).toBeFocused();
      await page.keyboard.insertText('after the picture');
      await expect(composer).toHaveText('after the picture');
    });
  } finally {
    await context.close();
  }
});
