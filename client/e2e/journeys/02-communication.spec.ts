/**
 * Journey 2: Communication
 *
 * Tests messaging features: send, edit, delete, reply, reactions,
 * pins, mentions, markdown, typing indicators, local full-text search
 * (also across a reload), read state.
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice and bob registered, server + channels exist).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { chapter, createContext, reportFailures } from './helpers';

const SERVER = 'Test Server';
const CHANNEL = 'general';
const ts = () => `${Date.now()}`;

test('Journey 2: Communication', async ({ browser }, testInfo) => {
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

  // Both navigate to Test Server → #general (all channels are E2EE); goto
  // waits until each can encrypt there
  await alice.goto(SERVER, CHANNEL);
  await bob.goto(SERVER, CHANNEL);

  // ---- Chapter: Basic Messaging ----
  const helloMsg = `Hello from alice ${ts()}`;

  await chapter(alicePage, testInfo, 'Basic Messaging', async () => {
    await alice.sendMessage(helloMsg);
    await alice.expectMessage(helloMsg);
    // Bob sees alice's message in real-time
    await bob.expectMessage(helloMsg);
  });

  // ---- Chapter: Edit & Delete ----
  const editMsg = `Edit me ${ts()}`;
  const editedMsg = `Edited ${ts()}`;
  const deleteMsg = `Delete me ${ts()}`;

  await chapter(alicePage, testInfo, 'Edit & Delete', async () => {
    await alice.sendMessage(editMsg);
    await alice.expectMessage(editMsg);

    await alice.editMessage(editMsg, editedMsg);
    await alice.expectMessage(editedMsg);
    // Encrypted edit needs time to propagate + decrypt on Bob's side
    await expect(bob.messageList.getByText(editedMsg)).toBeVisible();

    await alice.sendMessage(deleteMsg);
    await alice.expectMessage(deleteMsg);

    await alice.deleteMessage(deleteMsg);
    await alice.expectNoMessage(deleteMsg);
    await bob.expectNoMessage(deleteMsg);
  });

  // ---- Chapter: Replies ----
  const replyMsg = `Reply from bob ${ts()}`;

  await chapter(bobPage, testInfo, 'Replies', async () => {
    await bob.replyToMessage(helloMsg, replyMsg);
    await bob.expectMessage(replyMsg);
    await alice.expectMessage(replyMsg);
  });

  // ---- Chapter: Reactions ----
  await chapter(alicePage, testInfo, 'Reactions', async () => {
    // Alice adds reaction to bob's reply
    await alice.clickAddReaction(replyMsg);
    const picker = alicePage.getByRole('dialog');
    await expect(picker).toBeVisible();
    // Emojis render as Twemoji <img alt="😀"> (not text), so pick the first
    // grid emoji and capture which one it is to assert the same on bob's side.
    const firstEmoji = picker.locator('button[role="gridcell"]').first();
    await expect(firstEmoji).toBeVisible();
    const reactionEmoji = await firstEmoji.locator('img').getAttribute('alt');
    expect(reactionEmoji, 'picker emoji has no alt text').toBeTruthy();
    await firstEmoji.click();

    // Bob sees the same reaction on the reply (pill renders the emoji as <img>)
    const replyContainer = bob.messageList
      .locator('[data-message-id]')
      .filter({ hasText: replyMsg })
      .first();
    await expect(
      bob.emojiButton(reactionEmoji as string, replyContainer),
    ).toBeVisible();
  });

  // ---- Chapter: Custom Emoji Reactions ----
  const customEmojiMsg = `Custom emoji test ${ts()}`;

  await chapter(alicePage, testInfo, 'Custom Emoji Reactions', async () => {
    // Step 1: Create a small test PNG for the custom emoji upload
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-emoji-'));
    const emojiPath = path.join(tmpDir, 'testemoji.png');
    // 1x1 red PNG (smallest valid PNG)
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
      'base64',
    );
    fs.writeFileSync(emojiPath, pngBytes);

    // Step 2: Alice opens server settings → Emojis and uploads a custom emoji
    await alicePage.getByLabel('Server settings').click();
    const settingsNav = alicePage.locator(
      'nav[aria-label="Server settings sections"]',
    );
    await settingsNav.getByText('Emojis').click();
    await expect(
      alicePage.getByRole('heading', { name: 'Custom Emojis' }),
    ).toBeVisible();

    const fileChooserPromise = alicePage.waitForEvent('filechooser');
    await alicePage.getByRole('button', { name: 'Upload Emoji' }).click();
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles(emojiPath);

    // Wait for the emoji to appear in the list (name derived from filename: "testemoji")
    await expect(alicePage.getByText(':testemoji:')).toBeVisible();

    // Step 3: Navigate back to #general. The load below starts from the
    // emoji cache, which is written to localStorage on a 1 s debounce: wait
    // for the new emoji to be in it.
    await expect
      .poll(() =>
        alicePage.evaluate(() => localStorage.getItem('meza:emoji-cache')),
      )
      .toContain('testemoji');
    await alice.goto(SERVER, CHANNEL);

    // Step 4: Alice sends a message and reacts with the custom emoji
    await alice.sendMessage(customEmojiMsg);
    await alice.expectMessage(customEmojiMsg);
    await bob.expectMessage(customEmojiMsg);

    await alice.clickAddReaction(customEmojiMsg);
    // The emoji picker is rendered inside a Popover, which Radix gives role="dialog"
    const picker = alicePage.getByRole('dialog');
    await expect(picker).toBeVisible();

    // Search for the custom emoji — wait for a gridcell containing an <img>.
    // (Both custom and unicode emojis render as <img>; searching by the
    // custom name filters the grid down to the uploaded emoji.)
    const searchBox = picker.getByRole('searchbox', { name: /search/i });
    await expect(searchBox).toBeVisible();
    await searchBox.fill('testemoji');
    // Wait for the debounced search to filter to the custom emoji. All emojis
    // now render as <img> (Twemoji), so match the custom one by its alt
    // (":testemoji:") — a bare :has(img) matches every emoji and would react
    // with whichever sorts first.
    const customEmojiBtn = alice
      .emojiButton(':testemoji:', picker)
      .and(picker.locator('[role="gridcell"]'));
    await expect(customEmojiBtn.first()).toBeVisible();
    await customEmojiBtn.first().click();

    // Step 5: Verify Alice sees a reaction pill on the message
    const aliceMsgContainer = alice.messageList
      .locator('[data-message-id]')
      .filter({ hasText: customEmojiMsg })
      .first();
    // The reaction pill contains either an <img> (custom emoji rendered) or
    // a <span> with :testemoji: text (fallback). We first wait for any
    // reaction pill to appear, then assert it contains an image.
    const aliceReactionPill = aliceMsgContainer
      .locator('button:has(span)')
      .filter({ hasText: /1/ });
    await expect(aliceReactionPill.first()).toBeVisible();
    // Assert the pill renders an image, not :name: text fallback
    await expect(alice.emoji(':testemoji:', aliceMsgContainer)).toBeVisible();

    // Step 6: Verify Bob sees the custom emoji reaction as an image (the core fix).
    // Bob may not have synced the newly-uploaded custom emoji definition in real
    // time, which renders the pill as ":testemoji:" text instead of the image.
    // Load the app again (goto) to re-fetch the server's custom emoji list.
    await bob.goto(SERVER, CHANNEL);
    const bobMsgContainer = bob.messageList
      .locator('[data-message-id]')
      .filter({ hasText: customEmojiMsg })
      .first();
    const bobReactionPill = bobMsgContainer
      .locator('button:has(span)')
      .filter({ hasText: /1/ });
    await expect(bobReactionPill.first()).toBeVisible();
    await expect(bob.emoji(':testemoji:', bobMsgContainer)).toBeVisible();

    // Step 7: Bob clicks the reaction pill to pile-on
    await bob.emojiButton(':testemoji:', bobMsgContainer).click();

    // Reaction count should update to 2
    await expect(bob.emojiButton(':testemoji:', bobMsgContainer)).toContainText(
      '2',
    );

    // Clean up temp file
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ---- Chapter: Pins ----
  await chapter(alicePage, testInfo, 'Pins', async () => {
    const msgContainer = alice.messageList
      .locator('[data-message-id]')
      .filter({ hasText: helloMsg })
      .first();

    await msgContainer.click({ button: 'right' });
    await alicePage.getByRole('menuitem', { name: 'Pin Message' }).click();
    // Pinning has no confirmation step; the message shows its pin badge.
    await alice.expectPinned(helloMsg);
  });

  // ---- Chapter: Mentions ----
  await chapter(alicePage, testInfo, 'Mentions', async () => {
    await alice.composer.pressSequentially('@e2e', { delay: 30 });
    const autocomplete = alicePage.locator('.absolute.z-50');
    await expect(autocomplete).toBeVisible();

    await autocomplete.getByText('e2e_bob').first().click();
    await alice.composer.press('Enter');
    await expect(alice.composer).not.toContainText('e2e_bob');
    // The mention renders as a badge naming bob, for alice and for bob.
    await expect(alice.messageList.getByText('@e2e_bob').last()).toBeVisible();
    await expect(bob.messageList.getByText('@e2e_bob').last()).toBeVisible();
  });

  // ---- Chapter: Markdown ----
  await chapter(alicePage, testInfo, 'Markdown', async () => {
    const boldTs = ts();
    await alice.composer.pressSequentially(`**bold test ${boldTs}**`, {
      delay: 10,
    });
    await alice.composer.press('Enter');
    await expect(
      alice.messageList.locator('strong').filter({ hasText: boldTs }),
    ).toBeVisible();

    const italicTs = ts();
    await alice.composer.pressSequentially(`*italic test ${italicTs}*`, {
      delay: 10,
    });
    await alice.composer.press('Enter');
    await expect(
      alice.messageList.locator('em').filter({ hasText: italicTs }),
    ).toBeVisible();

    const codeText = `code-${ts()}`;
    await alice.composer.pressSequentially(`\`${codeText}\``, { delay: 10 });
    await alice.composer.press('Enter');
    await expect(
      alice.messageList.locator('code').filter({ hasText: codeText }),
    ).toBeVisible();
  });

  // ---- Chapter: Typing Indicators ----
  await chapter(alicePage, testInfo, 'Typing Indicators', async () => {
    // The client sends a typing event at most once per 3 s per channel
    // (sendTyping in core/src/gateway/gateway.ts), and the Markdown chapter
    // just typed here. Keep typing, as a user would, until bob sees it: the
    // first keystroke past the throttle sends the event.
    await expect(async () => {
      await alice.composer.press('a');
      await bob.expectTypingIndicator(1_000);
    }).toPass({ intervals: [250], timeout: 10_000 });
    await alice.composer.fill('');
  });

  // ---- Chapter: Search ----
  // Full-text search runs on the device over decrypted messages, from an
  // index persisted in IndexedDB (docs/ENCRYPTION.md, Local search index).
  // A word of letters only: the tokeniser splits digits into triplets.
  const searchWord = `zq${ts()
    .split('')
    .map((d) => 'abcdefghij'[Number(d)])
    .join('')}`;
  const searchMsg = `Searchable ${searchWord} from alice`;

  /**
   * Open search (Ctrl+K: Playwright's Desktop Chrome has a Linux user-agent),
   * search all channels and expect the message, text included, as a result.
   * Indexing is asynchronous, so the search is retried until it lands.
   */
  async function expectSearchFinds(page: typeof alicePage) {
    await page.keyboard.press('Control+k');
    const input = page.getByPlaceholder(/^Search /);
    await expect(input).toBeVisible();
    await page
      .getByRole('button', { name: 'All Channels', exact: true })
      .click();
    const result = page.getByRole('button', { name: new RegExp(searchMsg) });
    await expect(async () => {
      await input.fill(searchWord);
      await input.press('Enter');
      await expect(result).toBeVisible({ timeout: 2_000 });
    }).toPass({ intervals: [500], timeout: 20_000 });
  }

  await chapter(alicePage, testInfo, 'Search', async () => {
    await alice.sendMessage(searchMsg);
    await alice.expectMessage(searchMsg);
    await bob.expectMessage(searchMsg);

    // Alice's own message, and bob's copy of it (decrypted on arrival)
    await expectSearchFinds(alicePage);
    await expectSearchFinds(bobPage);

    // Reloading the app empties the worker's memory; the index on disk is
    // what is searched now.
    await alice.goto(SERVER, CHANNEL);
    await expectSearchFinds(alicePage);

    // Later chapters expect the channel in front
    await alice.goto(SERVER, CHANNEL);
    await bob.goto(SERVER, CHANNEL);
  });

  // ---- Chapter: Read State ----
  await chapter(alicePage, testInfo, 'Read State', async () => {
    // Alice navigates to voice channel (away from general)
    await alice.selectChannel('voice');

    // Bob sends a message in general
    await bob.sendMessage(`unread test ${ts()}`);

    // Alice should see unread indicator on general
    const channelNav = alicePage.locator('nav[aria-label="Channels"]');
    await expect(
      channelNav.getByRole('button', { name: /general \d+/ }),
    ).toBeVisible();

    // Alice clicks general → unread clears
    await alice.selectChannel('general');
    await expect(
      channelNav.getByRole('button', { name: /general \d+/ }),
    ).toHaveCount(0);
  });

  // ---- Chapter: Emoji Picker ----
  await chapter(alicePage, testInfo, 'Emoji Picker', async () => {
    await alicePage.getByLabel('Insert emoji').click();
    const picker = alicePage.getByRole('dialog');
    await expect(picker).toBeVisible();
    await expect(
      picker.getByRole('searchbox', { name: 'Search' }),
    ).toBeVisible();
    await alicePage.keyboard.press('Escape');
  });

  await aliceCtx.close();
  await bobCtx.close();
  reportFailures();
});
