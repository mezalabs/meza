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
import { openOnPhone } from '../pages/Shell';
import { createContext, PHONE } from './helpers';

test('Journey 16: Typing on a phone', async ({ browser }) => {
  test.setTimeout(90_000);

  const { context, page } = await createContext(browser, 'bob', PHONE);
  try {
    const bob = new ChannelPage(page);
    const composer = bob.channelComposer('general');
    // Unique per run, so a rerun on a kept stack matches only its own.
    const typed = `typed on a phone ${Date.now()}`;
    const picture = `picture-${Date.now()}.png`;

    await test.step('the keyboard types in an empty composer', async () => {
      await openOnPhone(page, 'general');
      await bob.waitForEncryption();
      // Desktop Chromium puts a tapped caret after the old placeholder, so
      // this step passed before the fix; the next one is the one that failed.
      await composer.tap();
      // What a keyboard's IME sends: text, with no key events to go by.
      await page.keyboard.insertText(typed);
      await expect(composer).toHaveText(typed);
      await bob.sendButton.tap();
      await bob.expectMessage(typed);
    });

    await test.step('and again once a picture is sent', async () => {
      const chooser = page.waitForEvent('filechooser');
      await page.getByTitle('Attach files').tap();
      await (await chooser).setFiles({
        name: picture,
        mimeType: 'image/png',
        buffer: Buffer.from(RED_PNG, 'base64'),
      });
      await bob.sendButton.tap();
      await expect(
        bob.messageList.locator(`img[alt="${picture}"]`),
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
