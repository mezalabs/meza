/**
 * Journey 15: Back from another app, on a phone
 *
 * Pictures cut off while the app was away load once it is back, rather than
 * staying broken for good: an <img> never retries on its own.
 *
 * Depends on the actors setup project (alice and bob are in Test Server).
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { RED_PNG } from '../pages/FileDrop';
import { channelItem, settingsButton } from '../pages/Shell';
import { createContext } from './helpers';

const SERVER = 'Test Server';

/** What the system does on the way out and back: hide, then show the page. */
async function leaveAndComeBack(page: Page) {
  for (const state of ['hidden', 'visible']) {
    await page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => s,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  }
}

test('Journey 15: Back from another app, on a phone', async ({ browser }) => {
  test.setTimeout(120_000);

  await test.step('alice has a profile picture', async () => {
    const { context, page } = await createContext(browser, 'alice');
    try {
      const alice = new ChannelPage(page);
      await alice.goto(SERVER, 'general');
      // Settings → Profile; a new picture waits for Save like any edit.
      await settingsButton(page).click();
      await page.getByRole('button', { name: 'Profile', exact: true }).click();
      await page.getByTestId('profile-avatar-input').setInputFiles({
        name: 'avatar.png',
        mimeType: 'image/png',
        buffer: Buffer.from(RED_PNG, 'base64'),
      });
      await page.getByRole('button', { name: 'Crop', exact: true }).click();
      await expect(
        page.getByRole('progressbar', { name: 'Uploading' }),
      ).toHaveCount(0, { timeout: 30_000 });
      const unsaved = page.getByRole('region', { name: 'Unsaved changes' });
      await unsaved.getByRole('button', { name: 'Save Changes' }).click();
      await expect(unsaved).toHaveCount(0);
      await alice.selectChannel('general');
      await alice.sendMessage(`with a picture ${Date.now()}`);
    } finally {
      await context.close();
    }
  });

  // Bob reads it: alice's own session would show the picture saved with
  // her login, from before she set it.
  const { context, page } = await createContext(browser, 'bob', {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const avatars = page
      .getByTestId('message-list')
      .locator('img[src*="/media/"]');

    await test.step('the pictures are cut off while the app is away', async () => {
      // The system drops downloads in flight when the app leaves the front,
      // and the network is not back yet for a moment after it returns.
      await page.route(/\/media\//, (route) =>
        route.abort('internetdisconnected'),
      );
      const tried = page.waitForRequest(/\/media\/\w+\/thumb/);
      // A phone opens on the channel list, so not openApp, which waits for
      // the channel list and the messages side by side.
      await page.goto('/');
      await channelItem(page, 'general').click();
      await expect(page.getByTestId('message-list')).toContainText(
        'with a picture',
      );
      await tried;
      // Failed: the initial shows, not a broken picture.
      await expect(avatars).toHaveCount(0);
    });

    await test.step('back in front: they load', async () => {
      await page.unroute(/\/media\//);
      await leaveAndComeBack(page);
      await expect(avatars.last()).toBeVisible();
      await expect
        .poll(() =>
          avatars
            .last()
            .evaluate(
              (img: HTMLImageElement) => img.complete && img.naturalWidth,
            ),
        )
        .toBeGreaterThan(0);
    });

    await test.step('a picture that loaded stays when the app leaves again', async () => {
      // Not cached, and the network not back yet on this return: a new
      // element would fail, and the picture turn back into the initial.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.route(/\/media\//, (route) =>
        route.abort('internetdisconnected'),
      );
      await leaveAndComeBack(page);
      await page.waitForTimeout(500);
      await expect(avatars.last()).toBeVisible();
      expect(
        await avatars
          .last()
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      ).toBeGreaterThan(0);
    });
  } finally {
    await context.close();
  }
});
