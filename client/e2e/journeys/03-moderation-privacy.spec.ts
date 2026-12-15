/**
 * Journey 3: Moderation & Privacy
 *
 * Tests role management, private channels and who gets their key, moving
 * channels between and within categories, moderation (delete others'
 * messages), DMs, message requests (via charlie), and user blocking.
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice, bob, charlie registered; server exists).
 */

import { expect, test } from '../fixtures';
import { TEST_SERVER } from '../helpers/auth';
import { ChannelPage } from '../pages/ChannelPage';
import { DMPage } from '../pages/DMPage';
import { channelItem, channelNav, openApp } from '../pages/Shell';
import {
  chapter,
  coreUrl,
  createContext,
  reportFailures,
  softStep,
} from './helpers';

const SERVER = TEST_SERVER;
const ts = () => `${Date.now()}`;

test('Journey 3: Moderation & Privacy', async ({ browser }, testInfo) => {
  test.setTimeout(180_000);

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

  // ---- Chapter: Roles ----
  await chapter(alicePage, testInfo, 'Roles', async () => {
    await openApp(alicePage);
    await alice.selectServer(SERVER);
    await alicePage.getByLabel('Server settings').click();
    await alicePage.getByRole('button', { name: 'Roles' }).click();

    // Verify roles created in Journey 1 exist
    await expect(
      alicePage.getByText('Admin', { exact: true }).first(),
    ).toBeVisible();
    await expect(alicePage.getByText('Moderator').first()).toBeVisible();

    // Navigate back
    await alice.selectServer(SERVER);
  });

  // ---- Chapter: Private Channels ----
  await chapter(bobPage, testInfo, 'Private Channels', async () => {
    await openApp(bobPage);
    await bob.selectServer(SERVER);

    // Bob should NOT see #private channel (not a member)
    const channelNav = bobPage.locator('nav[aria-label="Channels"]');
    await expect(
      channelNav
        .locator('[data-channel-type="private"]')
        .filter({ hasText: 'private' }),
    ).not.toBeVisible();

    // Alice should see #private channel (owner)
    await openApp(alicePage);
    await alice.selectServer(SERVER);
    const aliceNav = alicePage.locator('nav[aria-label="Channels"]');
    await expect(
      aliceNav
        .locator('[data-channel-type="private"]')
        .filter({ hasText: 'private' }),
    ).toBeVisible();
  });

  // ---- Chapter: Private Channel Keys ----
  // A private channel's key goes to its members, the owner and
  // administrators, never just to whoever has ViewChannel. A timed-out member
  // keeps ViewChannel through the @everyone deny, so a role change that makes
  // alice redistribute keys used to hand bob #private's key. Adding bob to
  // the channel gives him the key; removing him takes access to it away.
  await chapter(alicePage, testInfo, 'Private Channel Keys', async () => {
    await openApp(alicePage);
    await alice.selectServer(SERVER);
    await openApp(bobPage);
    await bob.selectServer(SERVER);
    const aliceCore = await coreUrl(alicePage);
    const bobCore = await coreUrl(bobPage);

    const bobId = await bobPage.evaluate(async (u) => {
      const core = await import(/* @vite-ignore */ u);
      return core.useAuthStore.getState().user.id as string;
    }, bobCore);
    const ids = await alicePage.evaluate(
      async ({ u, name }) => {
        const core = await import(/* @vite-ignore */ u);
        const server = Object.values(
          core.useServerStore.getState().servers,
        ).find((s) => (s as { name: string }).name === name) as {
          id: string;
        };
        const channel = core.useChannelStore
          .getState()
          .byServer[server.id].find(
            (c: { name: string }) => c.name === 'private',
          );
        const roles = await core.listRoles(server.id);
        const mod = roles.find((r: { name: string }) => r.name === 'Moderator');
        // alice holds the key she provisioned when she made #private.
        await core.fetchAndCacheChannelKeys(channel.id);
        return {
          serverId: server.id,
          channelId: channel.id as string,
          modId: mod.id as string,
          modPerms: String(mod.permissions),
          aliceHasKey: core.hasChannelKey(channel.id) as boolean,
        };
      },
      { u: aliceCore, name: SERVER },
    );
    expect(ids.aliceHasKey).toBe(true);

    // bob asks the key service for #private's key: true if he gets one.
    const bobGetsKey = () =>
      bobPage.evaluate(
        async ({ u, ch }) => {
          const core = await import(/* @vite-ignore */ u);
          try {
            await core.fetchAndCacheChannelKeys(ch);
          } catch {
            return false;
          }
          return core.hasChannelKey(ch) as boolean;
        },
        { u: bobCore, ch: ids.channelId },
      );
    const asAlice = <T>(f: string, args: unknown[]): Promise<T> =>
      alicePage.evaluate(
        async ({ u, f, args }) => {
          const core = await import(/* @vite-ignore */ u);
          // Dates and bigints don't survive evaluate(); revive them, nested too.
          const revive = (a: unknown): unknown => {
            if (typeof a === 'string' && a.startsWith('date:'))
              return new Date(Number(a.slice(5)));
            if (typeof a === 'string' && a.startsWith('bigint:'))
              return BigInt(a.slice(7));
            if (Array.isArray(a)) return a.map(revive);
            if (a && typeof a === 'object')
              return Object.fromEntries(
                Object.entries(a).map(([k, v]) => [k, revive(v)]),
              );
            return a;
          };
          const out = await core[f](...args.map(revive));
          return out === undefined
            ? null
            : JSON.parse(
                JSON.stringify(out, (_k, v) =>
                  typeof v === 'bigint' ? String(v) : v,
                ),
              );
        },
        { u: aliceCore, f, args },
      ) as Promise<T>;

    const VIEW_CHANNEL = 1n << 13n;
    const modPerms = BigInt(ids.modPerms);
    try {
      await softStep(
        alicePage,
        testInfo,
        'timed-out non-member gets no key',
        async () => {
          await asAlice('timeoutMember', [
            ids.serverId,
            bobId,
            `date:${Date.now() + 10 * 60_000}`,
          ]);
          // Granting ViewChannel on a role makes alice's client redistribute
          // every key it holds (distributeKeysForServer). Awaiting the same
          // redistribution makes sure it finished before bob looks.
          await asAlice('updateRole', [
            ids.modId,
            { permissions: `bigint:${modPerms & ~VIEW_CHANNEL}` },
          ]);
          await asAlice('updateRole', [
            ids.modId,
            { permissions: `bigint:${modPerms | VIEW_CHANNEL}` },
          ]);
          await asAlice('redistributeChannelKeys', [[ids.channelId]]);
          expect(await bobGetsKey()).toBe(false);
        },
      );
    } finally {
      await asAlice('removeTimeout', [ids.serverId, bobId]);
      await asAlice('updateRole', [
        ids.modId,
        { permissions: `bigint:${modPerms}` },
      ]);
    }

    await softStep(
      alicePage,
      testInfo,
      'added member gets the key',
      async () => {
        await asAlice('addChannelMember', [ids.channelId, bobId]);
        // alice's client wraps the key for bob when the member-add event
        // reaches it.
        await expect.poll(bobGetsKey, { timeout: 20_000 }).toBe(true);
      },
    );

    await softStep(
      alicePage,
      testInfo,
      'removed member loses access to the key',
      async () => {
        await asAlice('removeChannelMember', [ids.channelId, bobId]);
        await expect.poll(bobGetsKey, { timeout: 20_000 }).toBe(false);
      },
    );
  });

  // ---- Chapter: Channel Categories ----
  await chapter(alicePage, testInfo, 'Channel Categories', async () => {
    const t = ts();
    const alpha = `Alpha ${t}`;
    const beta = `Beta ${t}`;
    const one = `alpha-one-${t}`;
    const two = `alpha-two-${t}`;
    const loose = `loose-${t}`;
    const nav = channelNav(alicePage);
    const category = (page: typeof alicePage, name: string) =>
      channelNav(page).locator('[data-group-id]').filter({ hasText: name });
    const rowsIn = (page: typeof alicePage, name: string) =>
      category(page, name).locator('[data-channel-row]');
    const createChannel = async (name: string, inCategory?: string) => {
      await alicePage
        .getByLabel(
          inCategory
            ? `Create channel in ${inCategory}`
            : 'Create text channel',
        )
        .click();
      const dialog = alicePage.getByRole('dialog');
      await dialog.getByPlaceholder('new-channel').fill(name);
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(channelItem(alicePage, name)).toBeVisible();
    };
    // dnd-kit starts a drag after the pointer moves 8px; move in steps.
    const drag = async (
      from: string,
      to: { channel?: string; category?: string },
      half: 'upper' | 'lower' = 'upper',
    ) => {
      const src = await channelItem(alicePage, from).boundingBox();
      const target = to.channel
        ? channelItem(alicePage, to.channel)
        : category(alicePage, to.category ?? '').getByText(to.category ?? '', {
            exact: true,
          });
      const dst = await target.boundingBox();
      if (!src || !dst) throw new Error('drag: element not laid out');
      await alicePage.mouse.move(src.x + 20, src.y + src.height / 2);
      await alicePage.mouse.down();
      await alicePage.mouse.move(src.x + 20, src.y + src.height / 2 + 12, {
        steps: 4,
      });
      const y = dst.y + dst.height * (half === 'upper' ? 0.25 : 0.75);
      await alicePage.mouse.move(dst.x + 20, y, { steps: 12 });
      await alicePage.mouse.up();
    };

    await openApp(alicePage);
    await alice.selectServer(SERVER);
    for (const name of [alpha, beta]) {
      await alicePage.getByRole('button', { name: 'Create category' }).click();
      await alicePage.getByPlaceholder('New category name').fill(name);
      await alicePage.keyboard.press('Enter');
      await expect(category(alicePage, name)).toBeVisible();
    }
    // The sidebar moves at once and the server is told after. Quick moves
    // can reach the server out of order, and a reload can cancel one, so
    // each move waits until it has been saved.
    const saved = async (move: () => Promise<unknown>) => {
      const response = alicePage.waitForResponse(
        (r) => r.url().includes('/MoveChannel') && r.ok(),
      );
      await move();
      await response;
    };
    await createChannel(one, alpha);
    await createChannel(two, alpha);
    await createChannel(loose);
    await expect(rowsIn(alicePage, alpha)).toHaveText([one, two]);

    // Drag an uncategorised channel onto a category's header.
    await saved(() => drag(loose, { category: beta }));
    await expect(rowsIn(alicePage, beta)).toHaveText([loose]);

    // Reorder within a category: drop on the upper half of a row.
    await saved(() => drag(two, { channel: one }, 'upper'));
    await expect(rowsIn(alicePage, alpha)).toHaveText([two, one]);

    // Keyboard: Alt+Down past the end of Alpha moves into the top of Beta,
    // and focus stays on the moved row.
    const oneRow = nav.locator('[data-channel-row]').filter({ hasText: one });
    await oneRow.focus();
    await saved(() => alicePage.keyboard.press('Alt+ArrowDown'));
    await expect(rowsIn(alicePage, beta)).toHaveText([one, loose]);
    await expect(rowsIn(alicePage, alpha)).toHaveText([two]);
    await expect(
      nav.locator('[data-channel-row]').filter({ hasText: one }),
    ).toBeFocused();
    await saved(() => alicePage.keyboard.press('Alt+ArrowUp'));
    await expect(rowsIn(alicePage, alpha)).toHaveText([two, one]);
    await expect(
      nav.locator('[data-channel-row]').filter({ hasText: one }),
    ).toBeFocused();
    await saved(() => alicePage.keyboard.press('Alt+ArrowDown'));
    await expect(rowsIn(alicePage, beta)).toHaveText([one, loose]);

    // The server kept it: a reload shows the same order.
    await alicePage.reload();
    await alice.selectServer(SERVER);
    await expect(rowsIn(alicePage, alpha)).toHaveText([two]);
    await expect(rowsIn(alicePage, beta)).toHaveText([one, loose]);

    // Bob sees the moves, and without Manage Channels can't make any.
    await openApp(bobPage);
    await bob.selectServer(SERVER);
    await expect(rowsIn(bobPage, beta)).toHaveText([one, loose]);
    const bobLoose = channelNav(bobPage)
      .locator('[data-channel-row]')
      .filter({ hasText: loose });
    await expect(bobLoose).not.toHaveAttribute('aria-keyshortcuts', /.+/);
    await bobLoose.focus();
    await bobPage.keyboard.press('Alt+ArrowUp');
    await expect(rowsIn(bobPage, beta)).toHaveText([one, loose]);
  });

  // ---- Chapter: Moderation Actions ----
  await chapter(alicePage, testInfo, 'Moderation Actions', async () => {
    await alice.selectChannel('general');
    await bob.selectChannel('general');

    // Verify system messages from Journey 1 persisted and render correctly
    await softStep(
      alicePage,
      testInfo,
      'System messages persist across sessions',
      async () => {
        await alice.expectSystemMessage(/joined.*server/i);
      },
    );

    // Bob sends a message, alice deletes it (owner privilege)
    const modMsg = `mod-test ${ts()}`;
    await bob.sendMessage(modMsg);
    await alice.expectMessage(modMsg);
    await alice.deleteMessage(modMsg);
    await alice.expectNoMessage(modMsg);
  });

  // ---- Chapter: DMs ----
  await chapter(alicePage, testInfo, 'DMs', async () => {
    // Alice opens member list and starts DM with bob
    await alicePage.getByLabel('Show members').click();
    await alicePage.getByText('e2e_bob').last().click({ button: 'right' });
    await alicePage.getByRole('menuitem', { name: 'Message' }).click();

    // Wait for DM view to load (aria-label changes from channel to DM placeholder)
    const dmComposer = alicePage.locator('main').getByRole('textbox');
    await expect(dmComposer.first()).toHaveAttribute(
      'aria-label',
      /Type a message|Setting up encryption|Encryption unavailable/,
    );

    // Wait for encryption to finish initializing (pending → ready)
    await expect(dmComposer.first()).not.toHaveAttribute(
      'aria-label',
      /Setting up encryption|Encryption unavailable/,
      { timeout: 30_000 },
    );

    // Alice sends a DM
    const dmMsg = `DM from alice ${ts()}`;
    await dmComposer.first().fill(dmMsg);
    await dmComposer.first().press('Enter');

    // Verify alice sees her own message (confirms send succeeded)
    await expect(alicePage.getByText(dmMsg)).toBeVisible();

    // Bob loads the app, opens his DMs and reads it. The DM list shows the
    // display name (e.g. "e2e_alice" or "Alice ..."), not the username.
    await openApp(bobPage);
    const bobInbox = new DMPage(bobPage);
    await bobInbox.openHome();
    await bobInbox.openConversation(/alice/i);
    await expect(bobInbox.main.getByText(dmMsg)).toBeVisible();
  });

  // ---- Chapter: Message Requests (charlie) ----
  // Charlie shares no server with anyone (Journey 1) and keeps the default DM
  // privacy, message_requests, so a DM to him from a non-friend starts as a
  // request. The only way to reach a user you share no server with is their
  // profile, so Charlie sends friend requests and Alice and Bob message him
  // from his profile on the request. He accepts Alice's and declines Bob's.
  // Needs a fresh stack (task test:e2e wipes one): on a rerun the DMs already
  // exist and are no longer requests.
  const { context: charlieCtx, page: charliePage } = await createContext(
    browser,
    'charlie',
  );
  const charlie = new DMPage(charliePage);
  const aliceDMs = new DMPage(alicePage);
  const bobDMs = new DMPage(bobPage);

  await chapter(charliePage, testInfo, 'Message Requests', async () => {
    await openApp(charliePage);
    await charlie.openHome();
    for (const username of ['e2e_alice', 'e2e_bob']) {
      await charlie.sendFriendRequest(username);
    }

    // Alice and Bob each message Charlie from his profile. The DM is a
    // request: it reaches them as the sender, encrypted, but not Charlie's
    // conversation list.
    const fromAlice = `Request from alice ${ts()}`;
    const fromBob = `Request from bob ${ts()}`;
    for (const [sender, page, text] of [
      [aliceDMs, alicePage, fromAlice],
      [bobDMs, bobPage, fromBob],
    ] as const) {
      await openApp(page);
      await sender.openHome();
      await sender.messageFromFriendRequest('e2e_charlie');
      // Leave no friendship behind: accepting would turn the DM active.
      await sender.declineFriendRequest('e2e_charlie');
      await sender.openConversation(/charlie/i);
      await sender.send(text);
    }

    await expect(charlie.requestsButton).toContainText('2');
    await expect(charlie.conversations.getByText(/alice|bob/i)).toHaveCount(0);

    // Accept Alice's: the DM opens and her message decrypts for Charlie.
    await charlie.openRequest('e2e_alice');
    await charliePage
      .getByRole('button', { name: 'Accept', exact: true })
      .click();
    await charlie.waitForEncryption();
    await expect(
      charliePage.locator('main').getByText(fromAlice),
    ).toBeVisible();
    await expect(
      charlie.conversations.getByText(/alice/i).first(),
    ).toBeVisible();

    // Accepted means Charlie can reply, and Alice reads it.
    const reply = `Charlie accepts ${ts()}`;
    await charlie.send(reply);
    await expect(alicePage.locator('main').getByText(reply)).toBeVisible();

    // Decline Bob's: it leaves the requests and never becomes a conversation.
    await expect(charlie.requestsButton).toContainText('1');
    await charlie.openRequest('e2e_bob');
    await charliePage
      .getByRole('button', { name: 'Decline', exact: true })
      .click();
    await expect(charlie.requestsButton).toHaveCount(0);
    await expect(
      charliePage.locator('main').getByText('No pending requests'),
    ).toBeVisible();
    await expect(charlie.conversations.getByText(/bob/i)).toHaveCount(0);
    await expect(charliePage.getByText(fromBob)).toHaveCount(0);
  });

  await charlieCtx.close();
  await aliceCtx.close();
  await bobCtx.close();
  reportFailures();
});
