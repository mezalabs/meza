/**
 * Journey 21: Audit Log
 *
 * Bob, a moderator alice appoints in a server of her own, bans charlie and
 * renames a role. Alice opens Server Settings → Audit Log and reads both,
 * as sentences, and can filter to the ban.
 *
 * The server is made here, so the shared Test Server's members and roles are
 * left as other journeys expect them.
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice, bob,
 * charlie registered).
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { openApp } from '../pages/Shell';
import { chapter, coreUrl, createContext, reportFailures } from './helpers';

/** Call a @meza/core function in the page, as its signed-in user. */
async function core<T>(page: Page, fn: string, args: unknown[]): Promise<T> {
  const url = await coreUrl(page);
  return page.evaluate(
    async ({ u, fn, args }) => {
      const c = await import(/* @vite-ignore */ u);
      // bigints don't survive evaluate(); they travel as "bigint:<n>".
      const revive = (a: unknown) =>
        typeof a === 'string' && a.startsWith('bigint:')
          ? BigInt(a.slice(7))
          : a;
      const out = await c[fn](...args.map(revive));
      return out === undefined
        ? null
        : JSON.parse(
            JSON.stringify(out, (_k, v) =>
              typeof v === 'bigint' ? String(v) : v,
            ),
          );
    },
    { u: url, fn, args },
  ) as Promise<T>;
}

async function userId(page: Page): Promise<string> {
  const url = await coreUrl(page);
  return page.evaluate(async (u) => {
    const c = await import(/* @vite-ignore */ u);
    return c.useAuthStore.getState().user.id as string;
  }, url);
}

const BAN_MEMBERS = 1n << 1n;
const MANAGE_ROLES = 1n << 2n;

test('Journey 21: Audit Log', async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  const stamp = Date.now().toString(36);
  const serverName = `Audit ${stamp}`;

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
  for (const page of [alicePage, bobPage, charliePage]) await openApp(page);

  const ids = {
    serverId: '',
    helpersId: '',
    bobId: await userId(bobPage),
    charlieId: await userId(charliePage),
  };

  await chapter(alicePage, testInfo, 'Alice appoints a moderator', async () => {
    const server = await core<{ id: string }>(alicePage, 'createServer', [
      serverName,
    ]);
    ids.serverId = server.id;
    const invite = await core<{ code: string }>(alicePage, 'createInvite', [
      server.id,
    ]);
    await core(bobPage, 'joinServer', [invite.code]);
    await core(charliePage, 'joinServer', [invite.code]);
    // Charlie only needs to be a member: close their app so no channel-key
    // work of theirs is still running when they are banned.
    await charlieCtx.close();

    // Made first, so it sits below the moderators' role and bob may edit it.
    const helpers = await core<{ id: string }>(alicePage, 'createRole', [
      server.id,
      'Helpers',
    ]);
    ids.helpersId = helpers.id;
    const mods = await core<{ id: string }>(alicePage, 'createRole', [
      server.id,
      'Mods',
      `bigint:${BAN_MEMBERS | MANAGE_ROLES}`,
    ]);
    await core(alicePage, 'setMemberRoles', [server.id, ids.bobId, [mods.id]]);
  });

  await chapter(
    bobPage,
    testInfo,
    'Bob bans charlie and edits a role',
    async () => {
      await core(bobPage, 'banMember', [ids.serverId, ids.charlieId, 'spam']);
      await core(bobPage, 'updateRole', [ids.helpersId, { name: 'Helpers+' }]);
    },
  );

  await chapter(alicePage, testInfo, 'Alice reads the audit log', async () => {
    await openApp(alicePage);
    await new ChannelPage(alicePage).selectServer(serverName);
    await alicePage.getByLabel('Server settings').click();
    await alicePage.getByRole('button', { name: 'Audit Log' }).click();

    const entries = alicePage.getByRole('list', { name: 'Audit log entries' });
    await expect(entries.getByText(/bob.* banned .*charlie/i)).toBeVisible();
    await expect(entries.getByText('Reason: spam')).toBeVisible();
    await expect(
      entries.getByText(/updated the role @Helpers\+/),
    ).toBeVisible();
    await expect(
      entries.getByText('Name: “Helpers” → “Helpers+”'),
    ).toBeVisible();

    // Filtered to bans, the role edit goes.
    await alicePage.getByLabel('Action').selectOption('member.ban');
    await expect(entries.getByText(/banned .*charlie/i)).toBeVisible();
    await expect(entries.getByText(/updated the role/)).toHaveCount(0);
  });

  await bobCtx.close();
  await aliceCtx.close();
  reportFailures();
});
