/**
 * Journey 18: Part of the app's code fails to download
 *
 * The message box and the file viewer come in chunks of their own. A chunk
 * cut off by a network change says so in its place, with a retry; the rest of
 * the app keeps working instead of going blank.
 *
 * Depends on the actors setup project (setup/actors.setup.ts).
 */

import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { dropOn } from '../pages/FileDrop';
import { channelItem, openApp } from '../pages/Shell';
import { createContext } from './helpers';

test("Journey 18: Code that doesn't download can be tried again", async ({
  browser,
}) => {
  const { context, page } = await createContext(browser, 'alice');
  try {
    const alice = new ChannelPage(page);
    const id = Date.now();
    const note = `note-${id}.txt`;
    const tryAgain = page.getByRole('button', { name: 'Try again' });

    await test.step('the message box', async () => {
      const chunk = /\/ComposerEditor\.tsx/;
      await page.route(chunk, (route) => route.abort());
      // Not alice.goto, which waits for the message box.
      await openApp(page);
      await alice.selectServer('Test Server');
      await channelItem(page, 'general').click();
      await expect(
        page.getByText('The message box didn’t load.'),
      ).toBeVisible();
      // The rest of the app is there: another channel opens.
      await channelItem(page, 'private').click();
      await expect(tryAgain).toBeVisible();
      await channelItem(page, 'general').click();

      // Still no network: it says so again, and offers a reload.
      const reload = page.getByRole('button', { name: 'reload the app' });
      await expect(reload).toHaveCount(0);
      await tryAgain.click();
      await expect(reload).toBeVisible();

      await page.unroute(chunk);
      await tryAgain.click();
      await expect(alice.channelComposer('general')).toBeVisible();
      await alice.sendMessage(`after the retry ${id}`);
      await alice.expectMessage(`after the retry ${id}`);
    });

    await test.step('the file viewer', async () => {
      await dropOn(alice.messageList, [{ file: note, text: 'in the note' }]);
      await alice.sendMessage(`a note ${id}`);
      const chunk = /\/FilePreview\.tsx/;
      await page.route(chunk, (route) => route.abort());
      await alice.messageList
        .getByRole('button', { name: `Preview ${note}` })
        .click();
      await expect(page.getByText('The viewer didn’t load.')).toBeVisible();
      await page.unroute(chunk);
      await tryAgain.click();
      await expect(
        page.getByRole('dialog').getByText('in the note'),
      ).toBeVisible();
    });
  } finally {
    await context.close();
  }
});
