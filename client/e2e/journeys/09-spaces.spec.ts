/**
 * Journey 9: Spaces
 *
 * The Spaces acceptance gate:
 *   Alice posts a file, a curator files it, Alice deletes the message, and
 *   Bob can still open and decrypt the file from a fresh authorized device.
 * And its inverse: a file that was never filed disappears from /uploads
 * when its message is deleted.
 *
 * Also covers: enabling a Space from channel settings, the delete
 * confirmation note, sharing a kept file to chat, and a removed file
 * reading "File no longer available".
 *
 * Alice owns Test Server (Journey 1), so she holds Manage Channels and
 * Manage Space; she plays both poster and curator. Bob is a plain member.
 * Runs in a fresh channel so earlier journeys' data cannot interfere.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { loginViaUI, TEST_SERVER, TEST_USERS } from '../helpers/auth';
import { ChannelPage } from '../pages/ChannelPage';
import { channelItem } from '../pages/Shell';
import {
  chapter,
  createContext,
  createFreshContext,
  reportFailures,
  softStep,
} from './helpers';

const SERVER = TEST_SERVER;

function writeTempFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-spaces-'));
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

function spacePane(page: Page): Locator {
  return page.locator('section[aria-label="Space"]');
}

function spaceEntry(page: Page, name: string): Locator {
  return spacePane(page).locator(
    `[data-testid="space-entry"][data-entry-name="${name}"]`,
  );
}

/**
 * A tile's "⋯" menu. It is a Radix Popover portalled to <body> (with
 * role="dialog"), so it is found at page level, never inside the tile. Every
 * file's menu offers Download, which tells it apart from other dialogs; the
 * share card in chat has its own Download button, so don't look items up
 * across the whole page.
 */
function entryMenu(page: Page, name: string): Locator {
  return dialogWith(page, `Download ${name}`);
}

async function openEntryMenu(page: Page, name: string): Promise<Locator> {
  const tile = spaceEntry(page, name);
  await tile.hover();
  await tile.getByRole('button', { name: `More actions for ${name}` }).click();
  const menu = entryMenu(page, name);
  // Proves the menu is open before any absence check against it.
  await expect(menu).toBeVisible();
  return menu;
}

function menuItem(menu: Locator, label: string): Locator {
  return menu.getByRole('button', { name: label, exact: true });
}

/** Pick an item from a tile's menu and wait for the menu to close. */
async function entryAction(page: Page, name: string, label: string) {
  const menu = await openEntryMenu(page, name);
  await menuItem(menu, label).click();
  await expect(menu).toHaveCount(0);
}

/**
 * A modal dialog holding the given button. Radix Popover content also has
 * role="dialog", so a bare getByRole('dialog') can match the tile menu.
 */
function dialogWith(page: Page, button: string): Locator {
  return page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: button, exact: true }) });
}

async function openFolder(page: Page, label: string) {
  await spacePane(page)
    .getByRole('button', { name: `Open folder ${label}`, exact: true })
    .click();
  await expect(
    spacePane(page)
      .getByRole('navigation', { name: 'Folder path' })
      .getByRole('button', { name: label, exact: true }),
  ).toHaveAttribute('aria-current', 'page');
}

async function openSpaceRoot(page: Page) {
  await spacePane(page)
    .getByRole('navigation', { name: 'Folder path' })
    .getByRole('button', { name: 'Space', exact: true })
    .click();
}

/** Show a channel and wait for *its* composer (see selectChannel). */
async function openChannel(page: Page, name: string) {
  await new ChannelPage(page).selectChannel(name);
}

async function postFile(alice: ChannelPage, filePath: string, text: string) {
  const page = alice.page;
  await expect(page.getByTitle('Attach files')).toBeEnabled();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTitle('Attach files').click();
  await (await chooser).setFiles(filePath);
  await alice.composer.fill(text);
  await alice.composer.press('Enter');
  await alice.expectMessage(text);
}

test('Journey 9: Spaces', async ({ browser }, testInfo) => {
  test.setTimeout(240_000);

  const channel = `spaces-${Date.now().toString(36)}`;
  const keptName = `kept-${Date.now()}.txt`;
  const droppedName = `dropped-${Date.now()}.txt`;
  const keptContent = `filed Space content ${Date.now()} ${Math.random()}`;
  const keptMsg = `posting the keeper ${Date.now()}`;
  const droppedMsg = `posting the throwaway ${Date.now()}`;

  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const alice = new ChannelPage(alicePage);

  // ---- Chapter: Enable a Space ----
  await chapter(alicePage, testInfo, 'Enable Space', async () => {
    await alice.goto(SERVER, 'general');

    await alicePage.getByLabel('Create text channel').click();
    await expect(alicePage.getByRole('dialog')).toBeVisible();
    await alicePage.getByPlaceholder('new-channel').fill(channel);
    await alicePage.getByRole('button', { name: 'Create' }).click();
    await expect(alicePage.getByRole('dialog')).not.toBeVisible();
    await openChannel(alicePage, channel);

    const item = channelItem(alicePage, channel);
    await item.hover();
    await item.getByRole('button', { name: 'Channel settings' }).click();
    await alicePage
      .getByRole('navigation', { name: 'Channel settings sections' })
      .getByRole('button', { name: 'Space', exact: true })
      .click();

    await alicePage
      .getByRole('button', { name: 'Turn on', exact: true })
      .click();
    // The confirmation states that names are server-visible.
    await expect(
      alicePage.getByText(/visible\s+to the server/i).first(),
    ).toBeVisible();
    await alicePage.getByRole('button', { name: 'Turn on Space' }).click();
    await expect(alicePage.getByText('Space is on')).toBeVisible();

    // Back to the channel; its toolbar now offers the Space.
    await openChannel(alicePage, channel);
    await alicePage.getByRole('button', { name: 'Open Space' }).first().click();
    await expect(spacePane(alicePage)).toBeVisible();
    await expect(
      spacePane(alicePage).getByRole('button', { name: 'Open folder uploads' }),
    ).toBeVisible();
  });

  // ---- Chapter: Capture on send ----
  await chapter(alicePage, testInfo, 'Capture into /uploads', async () => {
    await postFile(alice, writeTempFile(keptName, keptContent), keptMsg);
    await postFile(
      alice,
      writeTempFile(droppedName, `throwaway ${Date.now()}`),
      droppedMsg,
    );

    await openFolder(alicePage, 'uploads');
    await expect(spaceEntry(alicePage, keptName)).toBeVisible();
    await expect(spaceEntry(alicePage, droppedName)).toBeVisible();

    // The viewer's ⋯ hands over to the entry's sheet. Focus stays off the
    // tile behind it, where Enter would open the viewer again.
    // By label: a role query can't see the tile while the sheet hides it.
    const opener = spaceEntry(alicePage, keptName).getByLabel(
      `Open ${keptName}`,
    );
    await opener.click();
    const viewer = alicePage.getByRole('dialog', {
      name: `Viewing ${keptName}`,
    });
    await viewer
      .getByRole('button', { name: `More actions for ${keptName}` })
      .click();
    await expect(viewer).toBeHidden();
    const sheet = entryMenu(alicePage, keptName);
    await expect(sheet).toBeVisible();
    await alicePage.keyboard.press('Enter');
    await expect(opener).not.toBeFocused();
    await expect(viewer).toBeHidden();
    await alicePage.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  });

  // ---- Chapter: File it ----
  await chapter(alicePage, testInfo, 'File into a folder', async () => {
    await openSpaceRoot(alicePage);
    await spacePane(alicePage)
      .getByRole('button', { name: 'New folder' })
      .click();
    const nameDialog = alicePage.getByRole('dialog');
    await nameDialog.getByLabel('Name').fill('Docs');
    await nameDialog.getByRole('button', { name: 'Create' }).click();
    await expect(nameDialog).not.toBeVisible();
    await expect(
      spacePane(alicePage).getByRole('button', { name: 'Open folder Docs' }),
    ).toBeVisible();

    await openFolder(alicePage, 'uploads');
    await entryAction(alicePage, keptName, `File ${keptName} in Space`);

    const picker = dialogWith(alicePage, 'File here');
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Docs' }).click();
    await picker.getByRole('button', { name: 'File here' }).click();
    await expect(picker).not.toBeVisible();

    // Filing moves the same entry out of the inbox.
    await expect(spaceEntry(alicePage, keptName)).toHaveCount(0);
  });

  // ---- Chapter: Delete both source messages ----
  await chapter(alicePage, testInfo, 'Delete source messages', async () => {
    await alice.clickDelete(keptMsg);
    const dialog = alicePage.getByRole('dialog');
    // The confirmation says a filed copy will remain.
    await expect(dialog.getByTestId('delete-space-note')).toBeVisible();
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await alice.expectNoMessage(keptMsg);

    await alice.deleteMessage(droppedMsg);
    await alice.expectNoMessage(droppedMsg);

    // Inverse acceptance: the unfiled file leaves /uploads.
    await openSpaceRoot(alicePage);
    await openFolder(alicePage, 'uploads');
    await expect(spaceEntry(alicePage, droppedName)).toHaveCount(0);

    // The filed copy stays, without "Show in chat".
    await openSpaceRoot(alicePage);
    await openFolder(alicePage, 'Docs');
    const kept = spaceEntry(alicePage, keptName);
    await expect(kept).toBeVisible();
    const keptMenu = await openEntryMenu(alicePage, keptName);
    await expect(menuItem(keptMenu, `Show ${keptName} in chat`)).toHaveCount(0);
    await alicePage.keyboard.press('Escape');
    await expect(keptMenu).toHaveCount(0);
  });

  // ---- Chapter: Bob, fresh device, opens and decrypts ----
  const { context: bobCtx, page: bobPage } = await createFreshContext(
    browser,
    'bob (fresh device)',
  );
  const bob = new ChannelPage(bobPage);

  await chapter(
    bobPage,
    testInfo,
    'Fresh device decrypts filed file',
    async () => {
      await loginViaUI(bobPage, TEST_USERS.bob.email, TEST_USERS.bob.password);
      await bob.goto(SERVER, 'general');
      await openChannel(bobPage, channel);

      await bobPage.getByRole('button', { name: 'Open Space' }).first().click();
      await expect(spacePane(bobPage)).toBeVisible();
      await openFolder(bobPage, 'Docs');

      const tile = spaceEntry(bobPage, keptName);
      await expect(tile).toBeVisible();
      // A plain member can view and download but not curate.
      const menu = await openEntryMenu(bobPage, keptName);
      await expect(menuItem(menu, `Remove ${keptName}`)).toHaveCount(0);
      await expect(menuItem(menu, `Move ${keptName}`)).toHaveCount(0);

      const download = bobPage.waitForEvent('download');
      await menuItem(menu, `Download ${keptName}`).click();
      const file = await download;
      const saved = await file.path();
      expect(saved).toBeTruthy();
      expect(fs.readFileSync(saved as string, 'utf-8')).toBe(keptContent);
    },
  );

  // ---- Chapter: Share to chat ----
  await chapter(alicePage, testInfo, 'Share kept file to chat', async () => {
    await entryAction(alicePage, keptName, `Share ${keptName} to chat`);

    const card = bob.messageList.locator(
      `[data-testid="space-ref-card"][data-entry-name="${keptName}"]`,
    );
    await expect(card).toBeVisible();
    // Generated fallback text is hidden on Spaces-aware clients.
    await expect(
      bob.messageList.getByText(/Shared from this channel's Space/),
    ).toHaveCount(0);
  });

  // ---- Soft: removing a kept file leaves its shares unavailable ----
  await softStep(
    alicePage,
    testInfo,
    'Removed file shows unavailable',
    async () => {
      await entryAction(alicePage, keptName, `Remove ${keptName}`);
      await dialogWith(alicePage, 'Remove')
        .getByRole('button', { name: 'Remove', exact: true })
        .click();
      await expect(spaceEntry(alicePage, keptName)).toHaveCount(0);

      // A fresh load resolves the reference again.
      await bob.goto(SERVER, 'general');
      await openChannel(bobPage, channel);
      await expect(
        bob.messageList.getByTestId('space-ref-unavailable').first(),
      ).toBeVisible();
    },
  );

  await aliceCtx.close();
  await bobCtx.close();
  reportFailures();
});
