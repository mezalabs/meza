/**
 * Journey 14: Profiles
 *
 * Alice edits her profile in Settings → Profile and watches the preview
 * follow her typing; nothing reaches the server until she saves, the new
 * avatar included. Bob then meets the profile where people do: her name on
 * a message, an @mention of her, and the full profile. Message opens the DM.
 * Last, Alice hides her profile and Bob's card says it is private.
 *
 * Depends on the actors setup project (alice and bob share Test Server).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { TEST_SERVER } from '../helpers/auth';
import { ChannelPage } from '../pages/ChannelPage';
import { openApp, settingsButton } from '../pages/Shell';
import { chapter, createContext, reportFailures } from './helpers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMAGE = path.join(HERE, '../screenshots/assets/stream.jpg');
const ts = () => `${Date.now()}`;

async function openProfileSettings(page: Page) {
  await settingsButton(page).click();
  await page.getByRole('button', { name: 'Profile', exact: true }).click();
  await expect(page.locator('#profile-display-name')).toBeVisible();
}

/**
 * Her name over a message. Messages run together under one header, so the
 * latest header that shows it.
 */
function authorName(page: Page, name: string): Locator {
  return page
    .getByTestId('message-list')
    .getByText(name, { exact: true })
    .last();
}

/** The card a name or mention opens. */
function card(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Profile' });
}

async function setProfileVisibility(page: Page, label: string) {
  await settingsButton(page).click();
  await page.getByRole('button', { name: 'Privacy & Safety' }).click();
  // The choice is saved first and checked once the server has it.
  const radio = page
    .getByRole('radiogroup', { name: /profile/i })
    .getByRole('radio', { name: new RegExp(`^${label}`) });
  await radio.click();
  await expect(radio).toBeChecked();
}

test('Journey 14: Profiles', async ({ browser }, testInfo) => {
  test.setTimeout(240_000);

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

  const name = `Alice P ${ts().slice(-6)}`;
  const pronouns = 'she/her';
  const bio = `Plays **co-op** most nights ${ts()}`;
  const bioText = bio.replace(/\*\*/g, '');

  // ---- Chapter: Editing, with a live preview ----
  await chapter(alicePage, testInfo, 'Edit profile', async () => {
    await openApp(alicePage);
    await openProfileSettings(alicePage);
    const preview = alicePage.getByTestId('profile-preview');
    const unsaved = alicePage.getByRole('region', { name: 'Unsaved changes' });

    await alicePage.locator('#profile-display-name').fill(name);
    await alicePage.locator('#profile-pronouns').fill(pronouns);
    await alicePage.locator('#profile-bio').fill(bio);

    // The preview follows the form before anything is saved.
    await expect(preview.getByTestId('profile-name')).toHaveText(name);
    await expect(preview.getByTestId('profile-pronouns')).toHaveText(pronouns);
    await expect(preview.getByTestId('profile-bio')).toContainText(bioText);
    await expect(unsaved).toBeVisible();

    // An empty name can't be saved, and says why.
    await alicePage.locator('#profile-display-name').fill('  ');
    await expect(
      alicePage.getByText('Your profile needs a display name.'),
    ).toBeVisible();
    await expect(
      unsaved.getByRole('button', { name: 'Save Changes' }),
    ).toBeDisabled();
    await alicePage.locator('#profile-display-name').fill(name);

    // A link, checked before it is sent.
    await alicePage.getByRole('button', { name: 'Add link' }).click();
    await alicePage.getByLabel('Address').fill('example.com');
    await expect(
      alicePage.getByText(/needs a web address starting with https/),
    ).toBeVisible();
    await alicePage.getByLabel('Address').fill('https://example.com/alice');

    // A new avatar waits for Save like everything else.
    await alicePage.getByTestId('profile-avatar-input').setInputFiles(IMAGE);
    await alicePage.getByRole('button', { name: 'Crop', exact: true }).click();
    await expect(
      alicePage.getByRole('progressbar', { name: 'Uploading' }),
    ).toHaveCount(0, { timeout: 30_000 });
    await expect(preview.locator('img').first()).toBeVisible();
    await expect(unsaved).toBeVisible();

    await unsaved.getByRole('button', { name: 'Save Changes' }).click();
    await expect(unsaved).toHaveCount(0);

    // Saved for real: a reload shows it.
    await openApp(alicePage);
    await openProfileSettings(alicePage);
    await expect(alicePage.locator('#profile-display-name')).toHaveValue(name);
    await expect(alicePage.locator('#profile-pronouns')).toHaveValue(pronouns);
    await expect(alicePage.locator('#profile-bio')).toHaveValue(bio);
    await expect(alicePage.getByLabel('Address')).toHaveValue(
      'https://example.com/alice',
    );
    await expect(
      alicePage.getByTestId('profile-preview').locator('img').first(),
    ).toBeVisible();
  });

  const hello = `Profile hello ${ts()}`;

  // ---- Chapter: What Bob sees ----
  await chapter(bobPage, testInfo, 'Viewing a profile', async () => {
    await openApp(alicePage);
    await alice.goto(TEST_SERVER, 'general');
    await alice.sendMessage(hello);

    await openApp(bobPage);
    await bob.goto(TEST_SERVER, 'general');
    await bob.expectMessage(hello);

    // Her name on the message opens her card.
    await authorName(bobPage, name).click();
    const profile = card(bobPage);
    await expect(profile.getByTestId('profile-name')).toHaveText(name);
    await expect(profile.getByTestId('profile-pronouns')).toHaveText(pronouns);
    await expect(profile.getByTestId('profile-bio')).toContainText(bioText);
    await expect(profile.getByTestId('profile-member-since')).toBeVisible();
    await expect(profile.getByTestId('profile-joined-server')).toBeVisible();

    // The full profile has the rest: her link.
    await profile.getByRole('button', { name: 'View full profile' }).click();
    const full = bobPage.getByTestId('profile-view');
    await expect(full.getByTestId('profile-bio')).toContainText(bioText);
    await expect(full.getByRole('link', { name: /Website/ })).toHaveAttribute(
      'href',
      'https://example.com/alice',
    );

    // Message opens the DM with her.
    await full.getByRole('button', { name: 'Message', exact: true }).click();
    await expect(full).toHaveCount(0);
    // A DM's composer, not the channel's "Message #general".
    await expect(
      bobPage.locator('main').getByRole('textbox', { name: /Type a message/ }),
    ).toBeVisible();

    // An @mention of her opens the same card.
    await bob.goto(TEST_SERVER, 'general');
    const mentionText = `ping ${ts()}`;
    await bob.mention(name, mentionText);
    await bobPage
      .getByTestId('message-list')
      .locator('[data-message-id]')
      .filter({ hasText: mentionText })
      .getByTestId('user-mention')
      .click();
    await expect(card(bobPage).getByTestId('profile-name')).toHaveText(name);
    await bobPage.keyboard.press('Escape');
  });

  // ---- Chapter: Hidden ----
  await chapter(bobPage, testInfo, 'Profile visibility', async () => {
    // Bob has her full profile cached. Her change goes out as identity only,
    // which makes his copy stale, so his next look asks the server again.
    await setProfileVisibility(alicePage, 'Nobody');
    try {
      await expect(async () => {
        await bobPage.keyboard.press('Escape');
        await authorName(bobPage, name).click();
        await expect(card(bobPage)).toContainText(
          'The rest of this profile is private.',
          { timeout: 2_000 },
        );
      }).toPass({ timeout: 20_000 });
      await expect(card(bobPage).getByTestId('profile-bio')).toHaveCount(0);
    } finally {
      await setProfileVisibility(alicePage, 'Everyone');
    }
  });

  await aliceCtx.close();
  await bobCtx.close();
  reportFailures();
});
