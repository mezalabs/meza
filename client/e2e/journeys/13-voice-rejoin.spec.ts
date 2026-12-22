/**
 * Journey 13: Back into voice after a restart
 *
 * Someone in a voice channel who reloads or restarts the app is put back
 * into it, and the voice bar's "Rejoining…" ends soon either way: connected,
 * or gone once the app gives up. The channel list loads all the while.
 *
 * Depends on the actors setup project (alice is in Test Server, which has a
 * voice channel).
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { channelNav, openApp } from '../pages/Shell';
import { createContext } from './helpers';

const SERVER = 'Test Server';

function voiceBar(page: Page) {
  return page.locator('aside');
}

test('Journey 13: Back into voice after a restart', async ({ browser }) => {
  test.setTimeout(180_000);
  const { context, page } = await createContext(browser, 'alice');
  const alice = new ChannelPage(page);
  await alice.goto(SERVER, 'general');
  await alice.selectChannel('voice');
  await expect(
    voiceBar(page).getByText('Voice Connected', { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  // The record is written once the room is up.
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage).some((k) =>
          k.startsWith('meza:voice-rejoin:'),
        ),
      ),
    )
    .toBe(true);

  await test.step('reload: back in the call', async () => {
    await page.reload();
    await expect(
      voiceBar(page).getByText('Voice Connected', { exact: true }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(
      channelNav(page).locator('[data-channel-type]').first(),
    ).toBeVisible();
  });

  await test.step('restart: a new window, the old one gone', async () => {
    // A new tab starts with no session key; carry this one's over, as the
    // desktop app's restart keeps it.
    const sk = await page.evaluate(() => sessionStorage.getItem('meza-sk'));
    await page.close();
    const next = await context.newPage();
    await next.addInitScript((value) => {
      if (value) sessionStorage.setItem('meza-sk', value);
    }, sk);
    await openApp(next);
    const rejoining = voiceBar(next).getByText('Rejoining…', { exact: true });
    const connected = voiceBar(next).getByText('Voice Connected', {
      exact: true,
    });
    await expect(connected).toBeVisible({ timeout: 15_000 });
    await expect(rejoining).toHaveCount(0);
    await expect(
      channelNav(next).locator('[data-channel-type]').first(),
    ).toBeVisible();
  });

  await test.step('crash: the old window never says goodbye', async () => {
    const [old] = context.pages();
    const sk = await old.evaluate(() => sessionStorage.getItem('meza-sk'));
    // LiveKit's signalling from now on goes nowhere, its leave included,
    // as when the process is killed.
    let cut = false;
    await old.routeWebSocket(/\/rtc/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => {
        if (!cut) server.send(m);
      });
      server.onMessage((m) => ws.send(m));
      ws.onClose(() => {});
    });
    await old.reload();
    await expect(
      voiceBar(old).getByText('Voice Connected', { exact: true }),
    ).toBeVisible({ timeout: 60_000 });
    // The room is up, and the record names its connection.
    await expect
      .poll(() =>
        old.evaluate(() => {
          const key = Object.keys(localStorage).find((k) =>
            k.startsWith('meza:voice-rejoin:'),
          );
          return key
            ? JSON.parse(localStorage.getItem(key) ?? '{}').participantSid
            : undefined;
        }),
      )
      .toBeTruthy();
    cut = true;
    await old.close({ runBeforeUnload: false });
    const next = await context.newPage();
    await next.addInitScript((value) => {
      if (value) sessionStorage.setItem('meza-sk', value);
    }, sk);
    await openApp(next);
    const rejoining = voiceBar(next).getByText('Rejoining…', { exact: true });
    const connected = voiceBar(next).getByText('Voice Connected', {
      exact: true,
    });
    // Its own connection, left behind, is replaced at once rather than
    // waited out while the server still lists it.
    await expect(connected).toBeVisible({ timeout: 15_000 });
    await expect(rejoining).toHaveCount(0);
    await expect(
      channelNav(next).locator('[data-channel-type]').first(),
    ).toBeVisible();
    await voiceBar(next).getByTitle('Disconnect').click();
  });

  await context.close();
});
