import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { channelItem, channelNav, openApp, serverButton } from './Shell';

/** Quote a value for a CSS attribute selector (`[alt="…"]`). */
function cssString(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

/**
 * Locator for a rendered emoji inside `scope`. Emojis render as images, never
 * as text: Unicode emojis as Twemoji `<img alt="😀">`, custom ones as
 * `<img alt=":name:">`. So `getByText` cannot find them; match the alt.
 */
export function emoji(scope: Page | Locator, alt: string): Locator {
  return scope.locator(`img[alt=${cssString(alt)}]`);
}

/** A button (reaction pill, picker cell) that shows the emoji. */
export function emojiButton(scope: Page | Locator, alt: string): Locator {
  return scope.locator(`button:has(img[alt=${cssString(alt)}])`);
}

export class ChannelPage {
  readonly page: Page;
  readonly messageList: Locator;
  readonly composer: Locator;
  readonly sendButton: Locator;
  constructor(page: Page) {
    this.page = page;
    this.messageList = page.locator('[data-testid="message-list"]');
    // ProseMirror editor uses role="textbox" with an aria-label containing
    // the placeholder text (e.g. "Message #general", "Type a message…").
    this.composer = page.getByRole('textbox', {
      name: /message #|type a message|type a reply|setting up encryption|encryption unavailable/i,
    });
    this.sendButton = page.getByRole('button', { name: 'Send' });
  }

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------

  /** Navigate to a server by clicking its icon in the sidebar. */
  async selectServer(serverName: string) {
    await serverButton(this.page, serverName).click();
    // Its channels have loaded. A failed load shows Retry instead, and fails.
    await expect(
      channelNav(this.page).locator('[data-channel-type]').first(),
    ).toBeVisible();
  }

  /**
   * The composer of the text channel `name`, once it can encrypt: until the
   * channel key is ready it reads "Setting up encryption…" instead.
   */
  channelComposer(name: string): Locator {
    return this.page.getByRole('textbox', {
      name: `Message #${name}`,
      exact: true,
    });
  }

  /**
   * Open a channel from the sidebar and wait until it shows: for a text
   * channel, its own composer with the key ready (not just any composer,
   * which would pass while the previous channel is still shown); for a voice
   * channel, which opens without joining, the voice panel.
   */
  async selectChannel(channelName: string) {
    const item = channelItem(this.page, channelName);
    await item.click();
    if ((await item.getAttribute('data-channel-type')) === 'voice') {
      await expect(
        this.page
          .locator('main')
          .getByText(/encrypted|connecting|join voice/i)
          .first(),
      ).toBeVisible();
    } else {
      await expect(this.channelComposer(channelName)).toBeVisible();
    }
  }

  /**
   * Open a voice channel and join its call with the panel's Join Voice
   * button, then wait until the join is through: the panel then lists the
   * LiveKit room, not the preview's polled participants, so a peer found in
   * it afterwards is in the room.
   */
  async joinVoice(channelName: string) {
    await this.selectChannel(channelName);
    const main = this.page.locator('main');
    await main
      .getByRole('button', { name: 'Join Voice', exact: true })
      .first()
      .click();
    await expect(main.getByText('Encrypted', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
  }

  /** Load the app, open a server's channel and wait until it can encrypt. */
  async goto(serverName: string, channelName: string) {
    await openApp(this.page);
    await this.selectServer(serverName);
    await this.selectChannel(channelName);
  }

  // ---------------------------------------------------------------------------
  // Sending messages
  // ---------------------------------------------------------------------------

  /**
   * Send a text message via the composer (Enter to send) and wait for the
   * composer to clear, which it does once the message is sent.
   */
  async sendMessage(text: string) {
    // Not while the key is pending: Enter would not send.
    await this.waitForEncryption();
    await this.composer.fill(text);
    await this.composer.press('Enter');
    await expect(this.composer).toHaveText('');
  }

  /**
   * Send "@name text", picking the user from the list "@" opens. It shows
   * display names, which journeys change; any part of one will do.
   */
  async mention(name: string, text: string) {
    await this.waitForEncryption();
    await this.composer.press('@');
    await this.page.locator('.absolute.z-50').getByText(name).first().click();
    await this.composer.pressSequentially(` ${text}`);
    await this.composer.press('Enter');
    await this.expectMessage(text);
  }

  /**
   * Paste `text` into the composer the way a user does: through the
   * clipboard and Ctrl+V. Unlike fill(), it keeps line breaks and tabs.
   */
  async pasteText(text: string) {
    await this.waitForEncryption();
    await this.page.evaluate((t) => navigator.clipboard.writeText(t), text);
    await this.composer.click();
    await this.composer.press('ControlOrMeta+v');
  }

  // ---------------------------------------------------------------------------
  // Message assertions (scoped to message list, NOT composer)
  // ---------------------------------------------------------------------------

  /** Assert a message with the given text is visible in the message list. */
  async expectMessage(text: string) {
    await expect(this.messageList.getByText(text)).toBeVisible();
  }

  /** Assert a message is NOT visible in the message list. */
  async expectNoMessage(text: string) {
    await expect(this.messageList.getByText(text)).not.toBeVisible();
  }

  /** An emoji rendered in the message list (or in `scope`); see emoji(). */
  emoji(alt: string, scope: Page | Locator = this.messageList): Locator {
    return emoji(scope, alt);
  }

  /** A reaction pill or picker cell showing the emoji; see emojiButton(). */
  emojiButton(alt: string, scope: Page | Locator = this.messageList): Locator {
    return emojiButton(scope, alt);
  }

  /** Return a locator for a message containing the given text (scoped to message list). */
  messageLocator(text: string): Locator {
    return this.messageList.getByText(text);
  }

  // ---------------------------------------------------------------------------
  // Hover actions (scoped to specific message element)
  // ---------------------------------------------------------------------------

  /** Get the message container (div[data-message-id]) for a given text.
   *  Uses .first() to avoid strict mode violations when multiple containers
   *  match (e.g. a reply that references the original message text). */
  messageContainer(text: string): Locator {
    return this.messageList
      .locator('[data-message-id]')
      .filter({ hasText: text })
      .first();
  }

  /** Hover over a message to reveal action buttons. */
  async hoverMessage(text: string) {
    await this.messageContainer(text).hover();
  }

  /** Click the Reply button on a hovered message. */
  async clickReply(messageText: string) {
    await this.hoverMessage(messageText);
    await this.messageContainer(messageText).getByTitle('Reply').click();
  }

  /** Click the Edit button on a hovered message. */
  async clickEdit(messageText: string) {
    await this.hoverMessage(messageText);
    await this.messageContainer(messageText).getByTitle('Edit').click();
  }

  /** Click the Delete button on a hovered message. */
  async clickDelete(messageText: string) {
    await this.hoverMessage(messageText);
    await this.messageContainer(messageText).getByTitle('Delete').click();
  }

  /** Click the Add Reaction button on a hovered message. */
  async clickAddReaction(messageText: string) {
    await this.hoverMessage(messageText);
    await this.messageContainer(messageText).getByTitle('Add reaction').click();
  }

  // ---------------------------------------------------------------------------
  // Edit flow
  // ---------------------------------------------------------------------------

  /** Edit a message inline: click edit, clear, type new text, press Enter to save. */
  async editMessage(oldText: string, newText: string) {
    await this.clickEdit(oldText);
    // The edit composer has aria-label="Edit message" to distinguish it from the main composer.
    const editArea = this.messageList.getByRole('textbox', {
      name: /edit message/i,
    });
    await expect(editArea).toBeVisible();
    await editArea.fill(newText);
    await editArea.press('Enter');
  }

  // ---------------------------------------------------------------------------
  // Delete flow
  // ---------------------------------------------------------------------------

  /** Delete a message: click delete, confirm in dialog. */
  async deleteMessage(text: string) {
    await this.clickDelete(text);
    // Confirmation dialog appears — click the Delete button in the dialog
    await this.page
      .getByRole('dialog')
      .getByRole('button', { name: 'Delete' })
      .click();
  }

  // ---------------------------------------------------------------------------
  // Reply flow
  // ---------------------------------------------------------------------------

  /** Reply to a message. */
  async replyToMessage(messageText: string, replyText: string) {
    await this.clickReply(messageText);
    // Composer aria-label changes to "Type a reply…"
    const replyComposer = this.page.getByRole('textbox', {
      name: /type a reply/i,
    });
    await expect(replyComposer).toBeVisible();
    await replyComposer.fill(replyText);
    await replyComposer.press('Enter');
    // Wait for composer to clear
    await expect(this.composer).toBeVisible();
  }

  // ---------------------------------------------------------------------------
  // Typing indicator
  // ---------------------------------------------------------------------------

  /** Assert the typing indicator is visible. */
  async expectTypingIndicator(timeout?: number) {
    await expect(this.page.getByText(/is typing|are typing/i)).toBeVisible({
      timeout,
    });
  }

  /** Assert no typing indicator is visible. */
  async expectNoTypingIndicator() {
    await expect(
      this.page.getByText(/is typing|are typing/i),
    ).not.toBeVisible();
  }

  // ---------------------------------------------------------------------------
  // Pinned messages
  // ---------------------------------------------------------------------------

  /** Assert a message has the pinned indicator. */
  async expectPinned(messageText: string) {
    const container = this.messageContainer(messageText);
    await expect(container.getByLabel('Pinned')).toBeVisible();
  }

  // ---------------------------------------------------------------------------
  // E2EE assertions
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // System message assertions
  // ---------------------------------------------------------------------------

  /** Assert a system message with the given text is visible (e.g. "joined the server"). */
  async expectSystemMessage(text: string | RegExp) {
    await expect(this.messageList.getByText(text)).toBeVisible();
  }

  /** Assert no raw JSON content like {"t":"..."} is visible in the message list. */
  async expectNoRawJson() {
    await expect(this.messageList.locator('text=/\\{"t":/')).toHaveCount(0);
  }

  /** Wait for encryption to initialize (composer aria-label stops saying "Setting up encryption"). */
  async waitForEncryption() {
    await expect(this.composer).not.toHaveAttribute(
      'aria-label',
      /Setting up encryption/,
    );
  }
}
