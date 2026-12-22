import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

/**
 * Direct messages: the DM column of the sidebar, the DMs home pane, the
 * Friends pane and message requests.
 */
export class DMPage {
  readonly page: Page;
  /** The sidebar's DM column: Friends, Requests and the conversation list. */
  readonly conversations: Locator;
  /** Sidebar entry to the message requests; rendered only while some pend. */
  readonly requestsButton: Locator;
  readonly main: Locator;
  readonly composer: Locator;

  constructor(page: Page) {
    this.page = page;
    this.conversations = page.locator('nav[aria-label="Direct Messages"]');
    this.requestsButton = this.conversations.getByRole('button', {
      name: /^Requests/,
    });
    this.main = page.locator('main');
    this.composer = this.main.getByRole('textbox').first();
  }

  /**
   * Show the DM column and the DMs home pane (Quick Actions, Pending). Load
   * the app with openApp() first, so its startup does not replace the pane.
   */
  async openHome() {
    await this.page
      .getByLabel('Servers')
      // By title: an unread badge inside becomes the accessible name.
      .locator('button[title="Direct Messages"]')
      .click();
    await this.conversations
      .getByRole('button', { name: 'Direct Messages', exact: true })
      .click();
    await expect(
      this.main.getByText('Quick Actions', { exact: true }),
    ).toBeVisible();
  }

  /** From the DMs home pane: Add Friend, by username. */
  async sendFriendRequest(username: string) {
    await this.openHome();
    await this.main.getByRole('button', { name: /Add Friend/ }).click();
    await this.main.getByLabel('Username').fill(username);
    await this.main
      .getByRole('button', { name: 'Send Friend Request', exact: true })
      .click();
    await expect(this.main.getByRole('alert')).toHaveText(
      `Friend request sent to ${username}!`,
    );
  }

  /** The DMs home pane's row for an incoming friend request. */
  private friendRequestRow(username: string): Locator {
    return this.main
      .locator('div')
      .filter({ hasText: 'Friend request' })
      .filter({ has: this.page.getByRole('button', { name: 'Decline' }) })
      .filter({ hasText: new RegExp(username.replace(/^e2e_/, ''), 'i') })
      .last();
  }

  /**
   * Open the requester's profile from their friend request on the DMs home
   * pane and press Message, which creates (or gets) the DM and opens it.
   * Then back to the home pane, where the request still is.
   */
  async messageFromFriendRequest(username: string) {
    const row = this.friendRequestRow(username);
    await expect(row).toBeVisible();
    // The name is a profile trigger; the avatar beside it is another.
    await row
      .getByRole('button')
      .filter({ hasText: new RegExp(username.replace(/^e2e_/, ''), 'i') })
      .first()
      .click();
    const profile = this.page.getByRole('dialog', { name: 'Profile' });
    await profile.getByRole('button', { name: 'Message', exact: true }).click();
    await expect(profile).toHaveCount(0);
    await expect(
      this.main.getByText('Quick Actions', { exact: true }),
    ).toHaveCount(0);
    await this.openHome();
  }

  async declineFriendRequest(username: string) {
    const row = this.friendRequestRow(username);
    await row.getByRole('button', { name: 'Decline', exact: true }).click();
    await expect(row).toHaveCount(0);
  }

  /** Open a conversation from the sidebar's DM list. */
  async openConversation(name: RegExp) {
    const entry = this.conversations.getByText(name).first();
    await expect(entry).toBeVisible();
    await entry.click();
    await this.waitForEncryption();
  }

  /** Wait until the open DM's composer has its channel key. */
  async waitForEncryption() {
    await expect(this.composer).toBeVisible();
    await expect(this.composer).toHaveAttribute(
      'aria-label',
      /Type a message/,
      {
        timeout: 30_000,
      },
    );
  }

  /** Send in the open DM and wait for it to show. */
  async send(text: string) {
    await this.composer.fill(text);
    await this.composer.press('Enter');
    await expect(this.main.getByText(text)).toBeVisible();
  }

  /** Open the message requests pane and select one sender's request. */
  async openRequest(username: string) {
    await this.requestsButton.click();
    await expect(
      this.main.getByRole('heading', { name: 'Message Requests' }),
    ).toBeVisible();
    await this.main
      .getByRole('button')
      .filter({ hasText: `@${username}` })
      .click();
    await expect(this.main.getByText('wants to message you')).toBeVisible();
  }
}
