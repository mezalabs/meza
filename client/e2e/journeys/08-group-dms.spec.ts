/**
 * Journey 8: Group DMs
 *
 * Covers encrypted group conversations end to end:
 * - Alice befriends bob and charlie (the create dialog only lists friends)
 * - Alice creates a group DM with both through the "Create Group DM" dialog,
 *   which provisions the channel key for all three members
 * - Each member sends a message, and every member decrypts all of them
 * - Alice adds dave, a user who never held the key: an online member's
 *   client wraps the key for him on the member-add event, and he decrypts
 *   messages sent before and after he joined
 * - Alice removes charlie: the group leaves his DM list and he stops
 *   receiving its messages, while the others carry on
 *
 * The app has no control for adding or removing group DM members yet (the
 * server allows it, and the gateway reacts to it), so those two steps call
 * the app's own `@meza/core` API in the page. Everything that follows them
 * (events, key distribution, decryption) runs as it would for a user.
 *
 * Depends on Journey 1 (alice, bob, charlie registered with saved auth).
 * Dave is registered here under a per-run name; nuke.ts removes him with the
 * other `e2e_` users.
 */

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { AuthPage } from '../pages/AuthPage';
import { ChannelPage } from '../pages/ChannelPage';
import { DMPage } from '../pages/DMPage';
import { chapter, createContext, reportFailures, softStep } from './helpers';

const ts = () => `${Date.now()}`;

/** Sent in every message; it renders as an image only once decrypted. */
const EMOJI = '🔐';

/** Wait for the app shell after a load. */
async function waitForShell(page: Page) {
  await expect(
    page.getByRole('button', { name: 'Settings', exact: true }),
  ).toBeVisible({ timeout: 15_000 });
}

/** Load the app fresh and show the DMs home pane. */
async function openDMs(page: Page): Promise<DMPage> {
  await page.goto('/');
  const dms = new DMPage(page);
  await dms.openHome();
  return dms;
}

/** The group's entry in the DM sidebar. */
function sidebarEntry(page: Page, groupName: string): Locator {
  return new DMPage(page).conversations
    .getByRole('button')
    .filter({ hasText: groupName });
}

/** Open the group from the DM sidebar and wait until it can encrypt. */
async function openGroup(page: Page, groupName: string): Promise<ChannelPage> {
  await new DMPage(page).openConversation(new RegExp(groupName));
  return new ChannelPage(page);
}

/** The rendered message carrying `token`. */
function messageWith(view: ChannelPage, token: string): Locator {
  return view.messageList
    .locator('[data-message-id]')
    .filter({ hasText: token })
    .first();
}

/**
 * Assert that `view` decrypted the message: its text and its emoji (which
 * renders as a Twemoji image, so it only shows if the body was decrypted
 * and parsed, not as ciphertext or a placeholder).
 */
async function expectDecrypted(view: ChannelPage, token: string) {
  const message = messageWith(view, token);
  await expect(message).toBeVisible({ timeout: 20_000 });
  await expect(view.emoji(EMOJI, message)).toBeVisible();
  await view.expectNoRawJson();
}

/**
 * Import the app's own `@meza/core`, the module instance the page runs, so
 * calls go through its signed-in client. Vite serves main.tsx with the bare
 * `@meza/core` specifier rewritten to the module's URL; importing that same
 * URL returns the live instance rather than a second copy.
 */
async function coreUrl(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const source = await (await fetch('/src/main.tsx')).text();
    const match = source.match(
      /from\s*["']([^"']*\/core\/src\/index\.ts[^"']*)["']/,
    );
    if (!match) throw new Error('main.tsx has no @meza/core import');
    return match[1];
  });
}

async function currentUserId(page: Page): Promise<string> {
  const url = await coreUrl(page);
  return page.evaluate(async (u) => {
    const core = await import(/* @vite-ignore */ u);
    const id = core.useAuthStore.getState().user?.id;
    if (!id) throw new Error('no signed-in user');
    return id as string;
  }, url);
}

/** The group's channel ID and participant IDs, from the page's DM store. */
async function groupInfo(
  page: Page,
  groupName: string,
): Promise<{ channelId: string; participantIds: string[] }> {
  const url = await coreUrl(page);
  return page.evaluate(
    async ({ u, name }) => {
      const core = await import(/* @vite-ignore */ u);
      const dm = core.useDMStore
        .getState()
        .dmChannels.find(
          (d: { channel?: { name?: string } }) => d.channel?.name === name,
        );
      if (!dm?.channel) throw new Error(`no group DM named ${name}`);
      return {
        channelId: dm.channel.id as string,
        participantIds: dm.participants.map((p: { id: string }) => p.id),
      };
    },
    { u: url, name: groupName },
  );
}

async function setMember(
  page: Page,
  op: 'add' | 'remove',
  channelId: string,
  userId: string,
) {
  const url = await coreUrl(page);
  await page.evaluate(
    async ({ u, op, channelId, userId }) => {
      const core = await import(/* @vite-ignore */ u);
      if (op === 'add') await core.addChannelMember(channelId, userId);
      else await core.removeChannelMember(channelId, userId);
    },
    { u: url, op, channelId, userId },
  );
}

test('Journey 8: Group DMs', async ({ browser, e2eeConsole }, testInfo) => {
  test.setTimeout(420_000); // registers dave (expensive crypto) and runs 4 users

  const run = ts();
  const groupName = `Group ${run}`;
  const suffix = Date.now().toString(36);
  const dave = {
    email: `e2e_dave_${suffix}@test.local`,
    username: `e2e_d${suffix}`,
    password: 'testpass123',
  };

  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );
  const { context: charlieCtx, page: charliePage } = await createContext(
    browser,
    'charlie',
  );

  // ---- Chapter: Friends ----
  await chapter(
    alicePage,
    testInfo,
    'Alice befriends bob and charlie',
    async () => {
      const aliceDMs = new DMPage(alicePage);
      await alicePage.goto('/');
      for (const username of ['e2e_bob', 'e2e_charlie']) {
        await aliceDMs.sendFriendRequest(username);
      }

      for (const page of [bobPage, charliePage]) {
        const dms = await openDMs(page);
        await dms.conversations
          .getByRole('button', { name: /^Friends/ })
          .click();
        await page.getByRole('button', { name: /^Pending/ }).click();
        const request = page
          .locator('div')
          .filter({ has: page.getByText('@e2e_alice', { exact: true }) })
          .filter({ has: page.getByRole('button', { name: 'Accept' }) })
          .last();
        await expect(request).toBeVisible({ timeout: 15_000 });
        await request.getByRole('button', { name: 'Accept' }).click();
        await expect(request).toHaveCount(0, { timeout: 10_000 });
      }
    },
  );

  // ---- Chapter: Create the group ----
  await chapter(alicePage, testInfo, 'Alice creates a group DM', async () => {
    // Reload so alice's friend list includes the accepted requests.
    await openDMs(alicePage);
    await alicePage.getByTitle('Create Group DM').click();
    const dialog = alicePage.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: 'Create Group DM' }),
    ).toBeVisible();
    await dialog.getByPlaceholder('My group chat').fill(groupName);
    await dialog.getByRole('button', { name: /bob/i }).click();
    await dialog.getByRole('button', { name: /charlie/i }).click();
    await expect(dialog.getByText('(2/9 selected)')).toBeVisible();
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog).not.toBeVisible({ timeout: 15_000 });

    await expect(sidebarEntry(alicePage, groupName)).toBeVisible({
      timeout: 15_000,
    });
    // Participant count badge.
    await expect(sidebarEntry(alicePage, groupName)).toContainText('3');
  });

  // ---- Chapter: Three-way encrypted exchange ----
  const firstRound: string[] = [];
  let alice!: ChannelPage;
  let bob!: ChannelPage;
  await chapter(
    alicePage,
    testInfo,
    'Members exchange encrypted messages',
    async () => {
      alice = await openGroup(alicePage, groupName);

      await openDMs(bobPage);
      bob = await openGroup(bobPage, groupName);
      await openDMs(charliePage);
      const charlie = await openGroup(charliePage, groupName);

      for (const [view, who] of [
        [alice, 'alice'],
        [bob, 'bob'],
        [charlie, 'charlie'],
      ] as const) {
        const token = `gdm-${who}-${ts()}`;
        await view.sendMessage(`${token} ${EMOJI}`);
        firstRound.push(token);
        for (const member of [alice, bob, charlie]) {
          await expectDecrypted(member, token);
        }
      }
    },
  );

  // ---- Chapter: Add a member ----
  const { context: daveCtx, page: davePage } = await createContext(
    browser,
    'dave',
  );
  await chapter(
    davePage,
    testInfo,
    'Dave is added and receives the key',
    async () => {
      const daveAuth = new AuthPage(davePage);
      await daveAuth.goto();
      await daveAuth.registerAndConfirm(
        dave.email,
        dave.username,
        dave.password,
      );
      await waitForShell(davePage);
      const daveId = await currentUserId(davePage);

      // Alice and bob stay on the group: their clients hold the key and
      // distribute it to dave when the member-add event arrives.
      const { channelId } = await groupInfo(alicePage, groupName);
      await setMember(alicePage, 'add', channelId, daveId);

      await softStep(alicePage, testInfo, 'Join system message', async () => {
        await alice.expectSystemMessage(/joined the group/i);
      });

      // Dave's gateway only subscribes to the channel after the add, so it
      // misses the event that would refresh his DM list: load it fresh.
      // An added member needing a reload is tracked in Ouijit task 91.
      await openDMs(davePage);
      const daveView = await openGroup(davePage, groupName);
      await expect(sidebarEntry(davePage, groupName)).toContainText('4');

      // History from before he joined is under the same static key.
      for (const token of firstRound) {
        await expectDecrypted(daveView, token);
      }

      const fromAlice = `gdm-after-add-${ts()}`;
      await alice.sendMessage(`${fromAlice} ${EMOJI}`);
      await expectDecrypted(daveView, fromAlice);

      const fromDave = `gdm-dave-${ts()}`;
      await daveView.sendMessage(`${fromDave} ${EMOJI}`);
      await expectDecrypted(alice, fromDave);
      await expectDecrypted(bob, fromDave);
    },
  );

  // ---- Chapter: Remove a member ----
  await chapter(alicePage, testInfo, 'Charlie is removed', async () => {
    const charlieId = await currentUserId(charliePage);
    const { channelId } = await groupInfo(alicePage, groupName);
    // Known bug, not by design (Ouijit task 91): charlie's client keeps this
    // group's key cached and, on its next connect, tries to redistribute it
    // to a channel it has left; the server refuses. Remove once fixed.
    e2eeConsole.allow(
      new RegExp(
        `^\\[charlie\\] \\[E2EE\\] redistributeChannelKeys failed for ${channelId}: .*permission_denied`,
      ),
    );
    await setMember(alicePage, 'remove', channelId, charlieId);

    // Live: the member-remove event drops the group from charlie's list.
    await expect(sidebarEntry(charliePage, groupName)).toHaveCount(0, {
      timeout: 15_000,
    });

    await softStep(alicePage, testInfo, 'Leave system message', async () => {
      await alice.expectSystemMessage(/left the group/i);
    });

    const afterRemoval = `gdm-after-remove-${ts()}`;
    await alice.sendMessage(`${afterRemoval} ${EMOJI}`);
    await expectDecrypted(bob, afterRemoval);

    // Still gone after a reload, and nothing new reached charlie.
    await openDMs(charliePage);
    await expect(sidebarEntry(charliePage, groupName)).toHaveCount(0);
    await expect(charliePage.getByText(afterRemoval)).toHaveCount(0);

    // The group lists the remaining three for alice.
    await expect
      .poll(
        async () =>
          (await groupInfo(alicePage, groupName)).participantIds.length,
        {
          timeout: 10_000,
        },
      )
      .toBe(3);
  });

  await daveCtx.close();
  await charlieCtx.close();
  await bobCtx.close();
  await aliceCtx.close();
  // [E2EE] console errors fail the test through the e2eeConsole fixture.
  reportFailures();
});
