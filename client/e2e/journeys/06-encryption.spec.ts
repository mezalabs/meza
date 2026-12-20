/**
 * Journey 6: Encryption
 *
 * Tests E2EE robustness: message content parsing, key distribution,
 * page refresh persistence, rapid bursts (on a slow connection too),
 * new-member bidirectional key availability, and scrolling back through
 * history across a key rotation and after a lost connection.
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice and bob registered, server + channels exist).
 */

import type { Locator, Page, WebSocketRoute } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { channelItem, reloadApp } from '../pages/Shell';
import { chapter, coreUrl, createContext, reportFailures } from './helpers';

const SERVER = 'Test Server';
const CHANNEL = 'general';
const ts = () => `${Date.now()}`;

/** Create a text channel in `server` through the page's own client. */
async function createTextChannel(
  page: Page,
  server: string,
  name: string,
): Promise<string> {
  const url = await coreUrl(page);
  return page.evaluate(
    async ({ u, server, name }) => {
      const core = await import(/* @vite-ignore */ u);
      const s = Object.values(core.useServerStore.getState().servers).find(
        (x) => (x as { name: string }).name === server,
      ) as { id: string };
      const channel = await core.createChannel(s.id, name);
      return channel.id as string;
    },
    { u: url, server, name },
  );
}

/**
 * Post `${prefix} 000` ... encrypted, as the composer would, but without
 * typing each one. Paced under the chat service's rate limit.
 */
async function postNumbered(
  page: Page,
  channelId: string,
  prefix: string,
  from: number,
  to: number,
) {
  const url = await coreUrl(page);
  await page.evaluate(
    async ({ u, channelId, prefix, from, to }) => {
      const core = await import(/* @vite-ignore */ u);
      for (let i = from; i < to; i++) {
        const text = `${prefix} ${String(i).padStart(3, '0')}`;
        const plaintext = core.buildMessageContent(text);
        const enc = await core.encryptMessage(channelId, plaintext);
        await core.sendMessage({
          channelId,
          encryptedContent: enc.data,
          keyVersion: enc.keyVersion,
          nonce: '',
          plaintext,
        });
        await new Promise((r) => setTimeout(r, 30));
      }
    },
    { u: url, channelId, prefix, from, to },
  );
}

/** Rotate the channel key for every member of `server`; the new version. */
async function rotateKey(
  page: Page,
  server: string,
  channelId: string,
): Promise<number> {
  const url = await coreUrl(page);
  return page.evaluate(
    async ({ u, server, channelId }) => {
      const core = await import(/* @vite-ignore */ u);
      const s = Object.values(core.useServerStore.getState().servers).find(
        (x) => (x as { name: string }).name === server,
      ) as { id: string };
      await core.listMembers(s.id);
      const ids = (
        core.useMemberStore.getState().byServer[s.id] as { userId: string }[]
      ).map((m) => m.userId);
      const keys = await core.getPublicKeys(ids);
      const current = core.getLatestKeyVersion(channelId) as number;
      return core.rotateChannelKey(
        channelId,
        new Map(Object.entries(keys)),
        current,
      ) as Promise<number>;
    },
    { u: url, server, channelId },
  );
}

/**
 * Scroll the list to its top and, in the same task (before the scroll event
 * can start loading a page), note the first row on screen and its offset.
 */
async function scrollToTopAndNoteRow(list: Locator) {
  return list.evaluate((el) => {
    el.scrollTop = 0;
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>('[data-message-id]')].find(
      (r) => r.getBoundingClientRect().top >= top,
    );
    return row
      ? {
          id: row.dataset.messageId ?? '',
          offset: row.getBoundingClientRect().top - top,
        }
      : null;
  });
}

/** Scroll up, loading page after page, to the channel's first message. */
async function scrollToStart(page: Page, list: Locator) {
  await expect(async () => {
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(page.getByTestId('channel-start')).toBeVisible({
      timeout: 1_000,
    });
  }).toPass({ timeout: 60_000 });
}

async function rowOffset(list: Locator, id: string) {
  return list.evaluate((el, id) => {
    const row = el.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
    return row
      ? row.getBoundingClientRect().top - el.getBoundingClientRect().top
      : null;
  }, id);
}

test('Journey 6: Encryption', async ({ browser }, testInfo) => {
  test.setTimeout(300_000);

  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );

  const alice = new ChannelPage(alicePage);
  const bob = new ChannelPage(bobPage);

  // Navigate; goto waits until each can encrypt in the channel
  await alice.goto(SERVER, CHANNEL);
  await bob.goto(SERVER, CHANNEL);

  // ---- Chapter 1: Happy path — send and receive encrypted messages ----
  await chapter(alicePage, testInfo, 'Happy path send/receive', async () => {
    const msg = `Hello encrypted ${ts()}`;
    await alice.sendMessage(msg);
    await alice.expectMessage(msg);
    await bob.expectMessage(msg);
    await alice.expectNoRawJson();
    await bob.expectNoRawJson();

    const reply = `Bob reply ${ts()}`;
    await bob.sendMessage(reply);
    await bob.expectMessage(reply);
    await alice.expectMessage(reply);
    await alice.expectNoRawJson();
    await bob.expectNoRawJson();
  });

  // ---- Chapter 2: Historical message decrypt for existing user ----
  await chapter(bobPage, testInfo, 'Historical messages readable', async () => {
    // Alice sends some messages while Bob is on the same channel
    const msgs = Array.from({ length: 3 }, (_, i) => `History ${i} ${ts()}`);
    for (const m of msgs) {
      await alice.sendMessage(m);
    }
    // Sent at all: one missing here was lost before it reached the server.
    for (const m of msgs) {
      await alice.expectMessage(m);
    }

    // Bob should see all messages as readable text
    for (const m of msgs) {
      await bob.expectMessage(m);
    }
    await bob.expectNoRawJson();
  });

  // ---- Chapter 3: New channel — first message encryption ----
  await chapter(alicePage, testInfo, 'New channel first message', async () => {
    // This test uses the existing general channel since creating channels
    // requires additional UI interaction. We verify the lazy init path
    // by sending a message immediately after navigation.
    const freshMsg = `Fresh channel msg ${ts()}`;
    await alice.sendMessage(freshMsg);
    await alice.expectMessage(freshMsg);
    await alice.expectNoRawJson();
    await bob.expectMessage(freshMsg);
    await bob.expectNoRawJson();
  });

  // ---- Chapter 4: Page refresh — crypto state persistence ----
  await chapter(bobPage, testInfo, 'Page refresh persistence', async () => {
    const preRefresh = `Pre-refresh ${ts()}`;
    await alice.sendMessage(preRefresh);
    await bob.expectMessage(preRefresh);

    // Bob refreshes the page
    await reloadApp(bobPage);
    await bob.selectServer(SERVER);
    await bob.selectChannel(CHANNEL);

    // All messages should still be readable after refresh
    await bob.expectMessage(preRefresh);
    await bob.expectNoRawJson();

    // Bob can send after refresh
    const postRefresh = `Post-refresh ${ts()}`;
    await bob.sendMessage(postRefresh);
    await bob.expectMessage(postRefresh);
    await alice.expectMessage(postRefresh);
  });

  // ---- Chapter 5: Rapid message burst — race condition stress ----
  await chapter(alicePage, testInfo, 'Rapid message burst', async () => {
    const burstMsgs = Array.from(
      { length: 10 },
      (_, i) => `Burst ${i} ${ts()}`,
    );
    for (const m of burstMsgs) {
      await alice.sendMessage(m);
    }

    // All messages visible for both users as readable text
    for (const m of burstMsgs) {
      await alice.expectMessage(m);
      await bob.expectMessage(m);
    }
    await alice.expectNoRawJson();
    await bob.expectNoRawJson();
  });

  // The composer clears at once, so the next message can be entered before
  // the last one has reached the server. None may be lost, nor overtake.
  await chapter(
    alicePage,
    testInfo,
    'Quick messages on a slow connection',
    async () => {
      const route = '**/meza.v1.ChatService/SendMessage';
      await alicePage.route(route, async (r) => {
        await new Promise((done) => setTimeout(done, 400));
        await r.continue();
      });
      const tag = `Quick${ts()}`;
      const msgs = [`${tag} one`, `${tag} two`, `${tag} three`];
      for (const m of msgs) {
        await alice.sendMessage(m);
      }
      for (const user of [alice, bob]) {
        await expect(user.messageLocator(tag)).toHaveText(msgs);
      }
      await alicePage.unroute(route);
    },
  );

  // ---- Chapter 6: Bidirectional key availability ----
  await chapter(
    bobPage,
    testInfo,
    'Bidirectional key availability',
    async () => {
      // Bob sends immediately — tests that Bob can encrypt
      const bobMsg = `Bob immediate ${ts()}`;
      await bob.sendMessage(bobMsg);
      await bob.expectMessage(bobMsg);
      await alice.expectMessage(bobMsg);
      await alice.expectNoRawJson();
      await bob.expectNoRawJson();
    },
  );

  // ---- Chapter 7: Scroll back through history across a key rotation ----
  // A channel shows its latest page first; scrolling up loads older pages
  // until its first message, each decrypted under the key version it was
  // sent with, without moving what is on screen.
  await chapter(
    bobPage,
    testInfo,
    'Scroll back across a key rotation',
    async () => {
      const name = `history-${ts()}`;
      const tag = `Hist${ts()}`;
      const channelId = await createTextChannel(alicePage, SERVER, name);
      await alice.selectChannel(name);
      await postNumbered(alicePage, channelId, tag, 0, 110);
      expect(await rotateKey(alicePage, SERVER, channelId)).toBeGreaterThan(1);
      await postNumbered(alicePage, channelId, tag, 110, 220);

      // The gateway already gave Bob most of these as they were sent. Loading
      // the app again leaves only what he fetches.
      await reloadApp(bobPage);
      await bob.selectServer(SERVER);
      await bob.selectChannel(name);
      await bob.expectMessage(`${tag} 219`);
      const list = bob.messageList;
      const rows = list.getByText(new RegExp(`^${tag} \\d{3}$`));
      // Only the latest page is loaded at first.
      await expect(rows).toHaveCount(50);
      await expect(bob.messageLocator(`${tag} 000`)).toHaveCount(0);

      // Near the top, the next page loads above without moving the rows
      // on screen.
      const anchor = await scrollToTopAndNoteRow(list);
      expect(anchor).not.toBeNull();
      await expect(rows).toHaveCount(100);
      const offset = await rowOffset(list, anchor?.id ?? '');
      expect(Math.abs((offset ?? 1e9) - (anchor?.offset ?? 0))).toBeLessThan(2);

      // Keep going to the start of the channel.
      await scrollToStart(bobPage, list);
      await bob.expectMessage(`${tag} 000`);
      // All 220, both key versions, decrypted.
      await expect(rows).toHaveCount(220);
      await bob.expectNoRawJson();
    },
  );

  // ---- Chapter 8: Messages missed while the connection was down ----
  // Bob's app holds a channel's live messages from before and after it lost
  // the connection, but not those in between. They must load all the same.
  await chapter(
    bobPage,
    testInfo,
    'Scroll back over a lost connection',
    async () => {
      let online = true;
      const sockets: WebSocketRoute[] = [];
      await bobPage.routeWebSocket(/\/ws$/, (ws) => {
        if (online) {
          ws.connectToServer();
          sockets.push(ws);
        } else {
          ws.close();
        }
      });
      await reloadApp(bobPage);
      await bob.selectServer(SERVER);
      await bob.selectChannel(CHANNEL);
      const url = await coreUrl(bobPage);
      const gatewayStatus = () =>
        bobPage.evaluate(async (u) => {
          const core = await import(/* @vite-ignore */ u);
          return core.useGatewayStore.getState().status as string;
        }, url);
      await expect.poll(gatewayStatus).toBe('connected');

      const name = `gap-${ts()}`;
      const tag = `Gap${ts()}`;
      const channelId = await createTextChannel(alicePage, SERVER, name);
      // Listed for Bob, so he gets its messages live.
      await expect(channelItem(bobPage, name)).toBeVisible();
      await postNumbered(alicePage, channelId, tag, 0, 20);
      online = false;
      for (const ws of sockets) await ws.close();
      await expect.poll(gatewayStatus).not.toBe('connected');
      await postNumbered(alicePage, channelId, tag, 20, 30);
      online = true;
      await expect.poll(gatewayStatus, { timeout: 45_000 }).toBe('connected');
      // More than a page, so the latest one doesn't reach back to the gap.
      await postNumbered(alicePage, channelId, tag, 30, 95);

      await bob.selectChannel(name);
      await bob.expectMessage(`${tag} 094`);
      await scrollToStart(bobPage, bob.messageList);
      await expect(
        bob.messageList.getByText(new RegExp(`^${tag} \\d{3}$`)),
      ).toHaveCount(95);
      await bob.expectNoRawJson();
    },
  );

  // [E2EE] console errors fail the test through the e2eeConsole fixture.
  await aliceCtx.close();
  await bobCtx.close();

  reportFailures();
});
