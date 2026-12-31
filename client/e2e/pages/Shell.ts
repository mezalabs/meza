import type { Locator, Page, Response } from '@playwright/test';
import { expect } from '@playwright/test';

/**
 * The signed-in app shell: the server rail, the channel column and the
 * dialogs that hang off them. Locators here survive unread badges, which
 * become part of a button's accessible name.
 */

/** The Settings button; it renders only once the shell is signed in. */
export function settingsButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Settings', exact: true });
}

/** Wait for the signed-in shell to render (not for its startup to settle). */
export async function waitForShell(page: Page): Promise<void> {
  await expect(settingsButton(page)).toBeVisible();
}

const LIST_SERVERS = '/meza.v1.ChatService/ListServers';

/**
 * Start waiting for the server list the shell fetches when it mounts. Call
 * before the load, sign-in or registration that mounts the shell, and pass
 * the result to settleStartup().
 */
export function serverListFetch(page: Page): Promise<Response> {
  return page.waitForResponse(
    (res) => new URL(res.url()).pathname === LIST_SERVERS,
  );
}

/**
 * Wait until the shell has finished its startup navigation.
 *
 * When the server list arrives, the shell points the main pane somewhere:
 * the first server's first text channel (Sidebar's auto-select), or Get
 * Started for a user with no server (Shell). Whatever a test opened before
 * that, such as the create-server wizard or Settings, is replaced, and the
 * test fails on a detached element. So act only after it settles.
 */
export async function settleStartup(
  page: Page,
  serverList: Promise<Response>,
): Promise<void> {
  const res = await serverList;
  expect(res.ok(), `${LIST_SERVERS} answered ${res.status()}`).toBe(true);
  await waitForShell(page);
  const rail = page.getByLabel('Servers');
  // Shown from the request until the list is in the store.
  await expect(rail.getByText('Loading…', { exact: true })).toHaveCount(0);
  if ((await serverIcons(page).count()) > 0) {
    await expect(channelNav(page)).toBeVisible();
    await expect(page.locator('[data-testid="message-list"]')).toBeVisible();
  } else {
    await expect(
      page.getByRole('heading', { name: 'Welcome to Meza' }),
    ).toBeVisible();
  }
}

/** Load the app and wait until its startup has settled. */
export async function openApp(page: Page): Promise<void> {
  const serverList = serverListFetch(page);
  await page.goto('/');
  await settleStartup(page, serverList);
}

/**
 * Load the app on a phone and open a channel. A phone opens on the channel
 * list, so not openApp, which waits for the list and the messages side by side.
 */
export async function openOnPhone(page: Page, channel: string): Promise<void> {
  await page.goto('/');
  await channelItem(page, channel).click();
}

/** Reload the app and wait until its startup has settled. */
export async function reloadApp(page: Page): Promise<void> {
  const serverList = serverListFetch(page);
  await page.reload();
  await settleStartup(page, serverList);
}

/** The server icons in the server rail (not DMs, Create or Join). */
export function serverIcons(page: Page): Locator {
  return page
    .getByLabel('Servers')
    .locator('button[title]:not([aria-label]):not([title="Direct Messages"])');
}

/** A server's icon in the server rail (by title: a badge changes its name). */
export function serverButton(page: Page, name: string): Locator {
  return page.getByLabel('Servers').locator(`button[title="${name}"]`).first();
}

/** The channel column of the selected server. */
export function channelNav(page: Page): Locator {
  return page.locator('nav[aria-label="Channels"]');
}

/** A channel's entry in the channel column. */
export function channelItem(page: Page, name: string): Locator {
  return channelNav(page)
    .locator('[data-channel-type]')
    .filter({ hasText: new RegExp(`^${escapeRegExp(name)}`) });
}

/** The number of mentions on a channel's entry, or on a server's icon. */
const MENTIONS = /^\d+ mentions?$/;

/**
 * A channel's name looks read or unread: bright and semibold when unread, else
 * grey, unless the channel is selected, which is bright too. `mentions` is the
 * badge's label; without it there must be no badge.
 */
async function expectChannelLooks(
  page: Page,
  channel: string,
  unread: boolean,
  mentions?: string,
) {
  const item = channelItem(page, channel);
  // A row under the pointer is bright.
  await page.mouse.move(0, 0);
  await expect
    .poll(() =>
      item.evaluate((row, name) => {
        const el = [...row.querySelectorAll('span')].find(
          (s) => s.textContent === name,
        );
        if (!el) return 'no name';
        const { color, fontWeight } = getComputedStyle(el);
        const probe = row.appendChild(document.createElement('i'));
        probe.style.cssText = 'color: var(--color-text); transition: none';
        const bright = getComputedStyle(probe).color;
        probe.remove();
        const selected = row.getAttribute('aria-current') === 'page';
        return `${color === bright ? 'bright' : 'grey'}${selected ? ' (selected)' : ''} ${fontWeight}`;
      }, channel),
    )
    .toMatch(unread ? /^bright.* 600$/ : /^(grey|bright \(selected\)) 400$/);
  // What a screen reader hears.
  await expect(item.getByText('Unread messages', { exact: true })).toHaveCount(
    unread && !mentions ? 1 : 0,
  );
  const badge = item.getByLabel(mentions ?? MENTIONS, { exact: true });
  if (mentions) {
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText(mentions.split(' ')[0]);
  } else {
    await expect(badge).toHaveCount(0);
  }
}

/** The channel shows as unread, with a badge such as "2 mentions" or none. */
export async function expectChannelUnread(
  page: Page,
  channel: string,
  mentions?: string,
): Promise<void> {
  await expectChannelLooks(page, channel, true, mentions);
}

/** The channel shows as read. */
export async function expectChannelRead(
  page: Page,
  channel: string,
): Promise<void> {
  await expectChannelLooks(page, channel, false);
}

/**
 * The badge on a server's icon: "Unread messages" (a dot), "2 mentions" (the
 * number), or null for none. The icon is described by it, else by its title.
 */
export async function expectServerMark(
  page: Page,
  server: string,
  label: string | null,
): Promise<void> {
  const button = serverButton(page, server);
  await expect(button).toHaveAccessibleDescription(label ?? server);
  const badge = button.locator('..').getByRole('img');
  if (label === null) {
    await expect(badge).toHaveCount(0);
    return;
  }
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText(/^\d+/.exec(label)?.[0] ?? '');
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Open Settings and log out; ends on the auth form. */
export async function logOut(page: Page): Promise<void> {
  await settingsButton(page).click();
  await page.getByLabel('Log out').click();
  await expect(
    page.getByRole('button', { name: 'Sign Up', exact: true }),
  ).toBeVisible();
}

/**
 * Create a server through the wizard (Friends template, default channels,
 * no onboarding) and open its #general channel.
 */
export async function createServer(page: Page, name: string): Promise<void> {
  await page.getByLabel('Create server').click();
  // By its description: the DM home's Friends row is a button too.
  await page.getByRole('button', { name: /hanging out with friends/ }).click();
  await page.getByLabel('Server name').fill(name);
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click(); // default channels
  await page.getByRole('button', { name: 'Skip' }).click(); // creates it
  // The wizard then shows its invite step, unless the sidebar got there
  // first: with no server selected, a new server is auto-selected and its
  // first channel opened. Either way, opening the server from the rail
  // selects it and shows #general.
  await serverButton(page, name).click();
  await expect(
    page.getByRole('textbox', { name: 'Message #general', exact: true }),
  ).toBeVisible();
}

/** Create an invite for the selected server and return its 8-char code. */
export async function createInvite(page: Page): Promise<string> {
  await page.getByLabel('Invite people').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Share this invite link')).toBeVisible();
  const link = dialog.locator('.font-mono').filter({ hasText: '/invite/' });
  await expect(link).toHaveText(/\/invite\/[a-z0-9]{8}/i);
  const code = (await link.textContent())?.match(
    /\/invite\/([a-z0-9]{8})/i,
  )?.[1];
  if (!code) throw new Error('invite dialog shows no invite code');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  return code.toLowerCase();
}

/** Join a server by invite code and wait for it in the server rail. */
export async function joinServer(
  page: Page,
  code: string,
  serverName: string,
): Promise<void> {
  await page.getByLabel('Join server').click();
  await expect(
    page.getByRole('heading', { name: 'Join a Server' }),
  ).toBeVisible();
  await page.getByLabel('Invite Code').fill(code);
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByText(serverName)).toBeVisible();
  await page.getByRole('button', { name: 'Join Server' }).click();
  await expect(serverButton(page, serverName)).toBeVisible();
}
