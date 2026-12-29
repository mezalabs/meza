/**
 * Journey 4: Media & Voice
 *
 * Tests file attachments in chat, picked or dropped from the desktop, and
 * that two peers in a voice channel
 * exchange end-to-end encrypted audio that each side decrypts and decodes, and
 * that a stream pane's controls float over the video and need a tap to show, and
 * that the voice lobby floats over its chat.
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice and bob registered, server + channels exist).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { dragAway, dragOver, dropOn, RED_PNG } from '../pages/FileDrop';
import { channelNav } from '../pages/Shell';
import {
  inboundDelta,
  installFakeScreen,
  installMediaProbe,
  measureRemoteAudio,
  readMedia,
} from '../pages/VoiceMedia';
import { chapter, createContext, reportFailures, softStep } from './helpers';

const SERVER = 'Test Server';
const ts = () => `${Date.now()}`;

/** Wait until the page has painted what it was last told to show. */
function nextPaint(page: Page) {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        // The second callback runs once the first one's frame is done, its
        // ResizeObservers included.
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

/**
 * Require that `page` decodes the other peer's audio through LiveKit's E2EE
 * decrypt transform. That transform drops every frame it cannot decrypt, so
 * packets alone could be dropped ciphertext; an audible decoded track with
 * little concealment means the frames were decrypted and played.
 */
async function expectDecryptedAudio(page: Page, who: string) {
  await expect
    .poll(async () => (await readMedia(page)).encodedStreams, {
      message: `${who}: E2EE transforms on the audio sender and receiver`,
      timeout: 30_000,
    })
    .toEqual({
      sender: expect.arrayContaining(['audio']),
      receiver: expect.arrayContaining(['audio']),
    });
  const before = await readMedia(page);
  const heard = await measureRemoteAudio(page, 3_000);
  const after = await readMedia(page);
  const delta = inboundDelta(before, after);
  await test.info().attach(`${who} inbound audio over 3 s`, {
    contentType: 'application/json',
    body: JSON.stringify({ heard, before, after, delta }, null, 2),
  });
  expect(
    delta.packetsReceived,
    `${who}: audio packets received`,
  ).toBeGreaterThan(0);
  expect(
    delta.totalSamplesReceived,
    `${who}: audio samples decoded`,
  ).toBeGreaterThan(0);
  expect(
    delta.concealedSamples / delta.totalSamplesReceived,
    `${who}: share of decoded audio that was concealment`,
  ).toBeLessThan(0.5);
  expect(heard.tracks, `${who}: remote audio tracks`).toBeGreaterThan(0);
  expect(
    heard.peakRms,
    `${who}: loudness of the decoded remote audio`,
  ).toBeGreaterThan(0.01);
}

/** The participants listed under the voice channel in the sidebar. */
function voiceSidebarList(page: Page) {
  return channelNav(page).locator('[data-voice-participants="voice"]');
}

/**
 * Takes over a page's GetVoiceChannelState polls. Until deliverStale, each
 * poll reaches the server at once but its answer is held back; deliverStale
 * then hands the page those old answers, and holds every later poll unsent
 * until stop. Calling deliverStale straight away holds every poll.
 */
async function holdVoiceStatePolls(page: Page) {
  const url = '**/meza.v1.VoiceService/GetVoiceChannelState';
  const stale: Array<() => Promise<void>> = [];
  let delivered = false;
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(url, async (route) => {
    if (delivered) {
      await released;
      await route.continue();
      return;
    }
    const response = await route.fetch();
    // Sent before deliverStale, answered after it: deliver it now.
    if (delivered) await route.fulfill({ response });
    else stale.push(() => route.fulfill({ response }));
  });
  return {
    held: () => stale.length,
    async deliverStale() {
      delivered = true;
      for (const answer of stale.splice(0)) await answer();
    },
    async stop() {
      release();
      // Waits for the held polls to be sent. A plain unroute sends them itself,
      // and the handler's own continue then fails as already handled.
      await page.unrouteAll({ behavior: 'wait' });
    },
  };
}

/** Create a small test text file. */
function createTestTextFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
  const filePath = path.join(dir, 'test-upload.txt');
  fs.writeFileSync(filePath, `E2E test file content ${Date.now()}`);
  return filePath;
}

test('Journey 4: Media & Voice', async ({ browser }, testInfo) => {
  test.setTimeout(180_000);

  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );

  await installMediaProbe(alicePage);
  await installMediaProbe(bobPage);
  await installFakeScreen(alicePage);

  const alice = new ChannelPage(alicePage);
  const bob = new ChannelPage(bobPage);

  // ---- Chapter: File Attachments ----
  await chapter(alicePage, testInfo, 'File Attachments', async () => {
    await alice.goto(SERVER, 'general');

    // Wait for E2EE channel key setup before attaching files — the attach
    // button is disabled while encryption is pending.
    await expect(alicePage.getByTitle('Attach files')).toBeEnabled();

    const txtPath = createTestTextFile();
    const fileChooserPromise = alicePage.waitForEvent('filechooser');
    await alicePage.getByTitle('Attach files').click();
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles(txtPath);

    await alice.composer.fill(`file upload ${ts()}`);
    await alice.composer.press('Enter');

    // Verify file appears in message list
    await expect(
      alice.messageList
        .getByText('test-upload.txt')
        .or(alice.messageList.locator('a[download]')),
    ).toBeVisible();
  });

  // ---- Chapter: Drop Files to Attach ----
  // Files dragged in from the desktop become drafts in the composer, as the
  // paperclip's do; bob then decrypts what alice sent.
  await chapter(alicePage, testInfo, 'Drop Files to Attach', async () => {
    const id = ts();
    const note = `drop-note-${id}.txt`;
    const image = `drop-image-${id}.png`;
    const noteText = `dropped from the desktop ${id}`;
    // Reads as "invoice-…exe.pdf": a right-to-left override hides .exe.
    const disguised = `invoice-${id}\u202Efdp.exe`;
    const trueName = `invoice-${id}fdp.exe`;
    await alice.goto(SERVER, 'general');
    await expect(alicePage.getByTitle('Attach files')).toBeEnabled();
    const dropLabel = alicePage.getByText('Drop to attach to #general', {
      exact: true,
    });
    const drafts = alicePage.getByRole('list', { name: 'Attachments' });
    const draft = (name: string) =>
      drafts.getByRole('listitem').filter({ hasText: name });

    // Dragged anywhere over the chat, the composer names where files go.
    await dragOver(alice.messageList, [{ file: note }]);
    await expect(dropLabel).toBeVisible();
    await dragAway(alice.messageList, [{ file: note }]);
    await expect(dropLabel).toBeHidden();

    // Text and links aren't files: no label, nothing attached.
    const link = [{ string: 'https://example.com', type: 'text/uri-list' }];
    await dragOver(alice.messageList, link);
    await expect(dropLabel).toBeHidden();
    await dropOn(alice.messageList, link);
    await expect(drafts).toHaveCount(0);

    // Several files at once; the oversized one and the folder are skipped
    // with a word, the rest wait in the composer.
    await dropOn(alice.messageList, [
      { file: note, text: noteText },
      { file: image, type: 'image/png', base64: RED_PNG },
      { file: disguised, type: 'application/octet-stream', text: 'MZ' },
      { file: `too-big-${id}.bin`, bytes: 50 * 1024 * 1024 + 1 },
      { folder: `folder-${id}` },
    ]);
    await expect(
      alicePage.getByText(`too-big-${id}.bin is over the 50 MB limit.`),
    ).toBeVisible();
    await expect(
      alicePage.getByText("Folders can't be attached; 1 folder skipped."),
    ).toBeVisible();
    // The picture as a thumbnail, the other two as file chips.
    await expect(draft(image).locator('img')).toBeVisible();
    await expect(draft(note)).toBeVisible();
    await expect(drafts.getByRole('listitem')).toHaveCount(3);
    // Nothing goes out until alice sends.
    await expect(alice.messageList.getByText(note)).toHaveCount(0);

    // Staged files belong to #general: switching this pane to another
    // channel neither shows nor sends them there, and coming back
    // restores them.
    await alice.selectChannel('private');
    await expect(drafts).toHaveCount(0);
    await alice.selectChannel('general');
    await expect(draft(image).locator('img')).toBeVisible();
    await expect(draft(note)).toBeVisible();

    await alice.composer.fill(`dropped files ${id}`);
    await alice.composer.press('Enter');
    await expect(
      alice.messageList.getByText(`dropped files ${id}`),
    ).toBeVisible();

    // Bob decrypts them: the image decodes, the note downloads intact,
    // and the disguised name shows what it is.
    await bob.goto(SERVER, 'general');
    await expect(
      bob.messageList.getByText(trueName, { exact: true }),
    ).toBeVisible();
    const bobImage = bob.messageList.getByRole('img', { name: image });
    await expect(bobImage).toBeVisible();
    await expect
      .poll(() =>
        bobImage.evaluate((img: HTMLImageElement) => img.naturalWidth),
      )
      .toBe(8);
    // A text file previews in the viewer; its Download button saves it.
    const download = bobPage.waitForEvent('download');
    await bob.messageList
      .getByRole('button', { name: `Download ${note}`, exact: true })
      .click();
    const saved = await (await download).path();
    expect(fs.readFileSync(saved, 'utf-8')).toBe(noteText);
  });

  // ---- Chapter: Voice Channel ----
  // Clicking a voice channel in the sidebar auto-connects (see
  // SidebarChannelItem). The panel's "Encrypted" badge appears once the join
  // RPC returns a token, before LiveKit even dials, so it is only the first
  // check: the chapter then requires both peers in the LiveKit room, both
  // publishing with E2EE, and each decoding the other's decrypted audio.
  await chapter(alicePage, testInfo, 'Voice Channel', async () => {
    await alice.selectServer(SERVER);
    await alice.selectChannel('voice');
    await bob.goto(SERVER, 'general');
    await bob.selectChannel('voice');

    for (const [who, page, peer] of [
      ['alice', alicePage, 'e2e_bob'],
      ['bob', bobPage, 'e2e_alice'],
    ] as const) {
      const panel = page.locator('main');
      await expect(
        panel.getByText('Encrypted', { exact: true }),
        `${who}: voice panel connected`,
      ).toBeVisible();
      // Participant rows come from the LiveKit room itself (useParticipants),
      // so the peer's row means both joined the room. Each lock is the
      // participant's E2EE status as LiveKit reports it.
      await expect(
        panel.getByText('(you)', { exact: true }),
        `${who}: own row in the room`,
      ).toHaveCount(1);
      await expect(
        panel.getByText(peer, { exact: true }),
        `${who}: ${peer} in the room`,
      ).toBeVisible({ timeout: 30_000 });
      // A soft step: a missing lock fails the journey, but the media checks
      // below still run and report on their own.
      await softStep(
        page,
        testInfo,
        `${who}: both participants encrypted`,
        async () => {
          await expect(panel.getByTitle('End-to-end encrypted')).toHaveCount(
            2,
            {
              timeout: 30_000,
            },
          );
        },
      );
    }

    await expectDecryptedAudio(alicePage, 'alice');
    await expectDecryptedAudio(bobPage, 'bob');

    // Alice leaves: Bob's room loses her row.
    await alicePage.locator('main').getByTitle('Disconnect').click();
    await expect(
      alicePage.locator('main').getByText('Encrypted', { exact: true }),
    ).not.toBeVisible();
    await expect(
      bobPage.locator('main').getByText('e2e_alice', { exact: true }),
    ).toHaveCount(0);

    await bobPage.locator('main').getByTitle('Disconnect').click();
    await expect(
      bobPage.locator('main').getByText('Encrypted', { exact: true }),
    ).not.toBeVisible();
  });

  // ---- Chapter: Voice Sidebar ----
  // Both peers click the voice channel at once, and each sidebar must list
  // both. The sidebar reads a store fed live by the LiveKit room and by a
  // 10 s poll of GetVoiceChannelState for every voice channel. The poll is
  // taken over here (holdVoiceStatePolls) so it can neither hide a broken
  // live path nor arrive in a lucky order: each page's last poll before the
  // join is answered only after both are in the room, the way a slow answer
  // to a poll sent just before a join lands, and later polls wait until the
  // checks are done.
  await chapter(alicePage, testInfo, 'Voice Sidebar', async () => {
    const polls = [
      await holdVoiceStatePolls(alicePage),
      await holdVoiceStatePolls(bobPage),
    ];
    for (const p of polls) {
      await expect
        .poll(() => p.held(), {
          message: 'a voice state poll answered before the join',
          timeout: 15_000,
        })
        .toBeGreaterThan(0);
    }

    await Promise.all([
      alice.selectChannel('voice'),
      bob.selectChannel('voice'),
    ]);
    const pages = [
      ['alice', alicePage, 'e2e_bob'],
      ['bob', bobPage, 'e2e_alice'],
    ] as const;
    for (const [who, page, peer] of pages) {
      await expect(
        page.locator('main').getByText(peer, { exact: true }),
        `${who}: ${peer} in the room`,
      ).toBeVisible({ timeout: 30_000 });
    }
    for (const p of polls) await p.deliverStale();

    for (const [who, page] of pages) {
      const sidebar = voiceSidebarList(page);
      for (const name of ['e2e_alice', 'e2e_bob']) {
        await expect(
          sidebar.getByText(name, { exact: true }),
          `${who}: ${name} under the voice channel in the sidebar`,
        ).toBeVisible({ timeout: 3_000 });
      }
    }
    for (const p of polls) await p.stop();

    // Bob is still in the room, so Alice leaving reaches his sidebar live.
    // Alice, out of the room, learns of Bob leaving from the next poll.
    await alicePage.locator('main').getByTitle('Disconnect').click();
    await expect(
      voiceSidebarList(bobPage).getByText('e2e_alice', { exact: true }),
      'bob: e2e_alice gone from the sidebar',
    ).toHaveCount(0, { timeout: 3_000 });
    await bobPage.locator('main').getByTitle('Disconnect').click();
    await expect(
      voiceSidebarList(bobPage),
      'bob: nobody under the voice channel',
    ).toHaveCount(0, { timeout: 3_000 });
    await expect(
      voiceSidebarList(alicePage),
      'alice: nobody under the voice channel, after a poll',
    ).toHaveCount(0, { timeout: 15_000 });

    // Alice is in the room before Bob joins, so Bob gets her in LiveKit's
    // join response, which announces no ParticipantConnected. Every poll is
    // held, so only the room itself can put her in his sidebar.
    const blocked = [
      await holdVoiceStatePolls(alicePage),
      await holdVoiceStatePolls(bobPage),
    ];
    for (const p of blocked) await p.deliverStale();
    await alice.selectChannel('voice');
    await expect
      .poll(async () => (await readMedia(alicePage)).outboundAudioPacketsSent, {
        message: 'alice: publishing in the room',
        timeout: 30_000,
      })
      .toBeGreaterThan(0);
    await bob.selectChannel('voice');
    await expect(
      bobPage.locator('main').getByText('e2e_alice', { exact: true }),
      'bob: e2e_alice in the room',
    ).toBeVisible({ timeout: 30_000 });
    for (const [who, page] of pages) {
      for (const name of ['e2e_alice', 'e2e_bob']) {
        await expect(
          voiceSidebarList(page).getByText(name, { exact: true }),
          `${who}, joined in turn: ${name} in the sidebar`,
        ).toBeVisible({ timeout: 3_000 });
      }
    }
    for (const p of blocked) await p.stop();
    await alicePage.locator('main').getByTitle('Disconnect').click();
    await bobPage.locator('main').getByTitle('Disconnect').click();
  });

  // ---- Chapter: Voice Lobby ----
  // The open lobby floats over the channel's chat: toggling it moves neither
  // the messages nor the composer, it never reaches the composer, and what it
  // covers can be scrolled out from under it, in a chat too short to scroll
  // otherwise.
  await chapter(alicePage, testInfo, 'Voice Lobby', async () => {
    const viewport = alicePage.viewportSize();
    await alice.selectChannel('Hangout');
    await expect(alice.channelComposer('Hangout')).toBeVisible();
    const first = `lobby first ${ts()}`;
    const last = `lobby last ${ts()}`;
    await alice.sendMessage(first);
    await alice.sendMessage(last);
    const lobby = alicePage.getByTestId('voice-lobby');
    const hide = alicePage.getByLabel('Hide voice lobby');
    const show = alicePage.getByLabel('Show voice lobby');
    const boxOf = async (target: Locator) => {
      const box = await target.boundingBox();
      if (!box) throw new Error('not laid out');
      return box;
    };

    try {
      for (const height of [720, 420]) {
        await alicePage.setViewportSize({ width: 1280, height });
        await expect(lobby).toBeVisible();
        // The list scrolls back to its end once it is told of its new size,
        // in the frame that paints it. Measuring sooner forces a layout in
        // between, which nobody sees.
        await nextPaint(alicePage);
        const targets = [
          alice.messageList,
          alice.messageList.getByText(last),
          alice.channelComposer('Hangout'),
        ];
        const open = await Promise.all(targets.map(boxOf));
        await hide.click();
        await expect(lobby).toHaveCount(0);
        const closed = await Promise.all(targets.map(boxOf));
        await show.click();
        await expect(lobby).toBeVisible();
        const reopened = await Promise.all(targets.map(boxOf));
        for (const [i, box] of closed.entries()) {
          for (const other of [open[i], reopened[i]]) {
            expect(Math.abs(other.y - box.y)).toBeLessThan(1);
            expect(Math.abs(other.height - box.height)).toBeLessThan(1);
          }
        }
        const lobbyBox = await boxOf(lobby);
        const lobbyEnd = lobbyBox.y + lobbyBox.height;
        expect(lobbyEnd, 'lobby floats over the list').toBeGreaterThan(
          closed[0].y,
        );
        expect(lobbyEnd, 'newest message in view').toBeLessThan(
          closed[0].y + closed[0].height,
        );
        await alice.messageList.evaluate((el) => {
          el.scrollTop = 0;
        });
        expect(
          (await boxOf(alice.messageList.locator('[data-message-id]').first()))
            .y,
          'first message clears the lobby',
        ).toBeGreaterThanOrEqual(lobbyEnd);
        await alice.messageList.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
      }
    } finally {
      if (viewport) await alicePage.setViewportSize(viewport);
    }
    await alicePage.locator('main').getByTitle('Disconnect').click();
  });

  // ---- Chapter: Stream Pane ----
  // Bob watches alice's screen on a touchscreen with a mouse. The pane's
  // header and bottom controls float over the video: showing them never moves
  // it, and the tap that brings them up presses nothing.
  await chapter(alicePage, testInfo, 'Stream Pane', async () => {
    const { context, page } = await createContext(browser, 'bob', {
      hasTouch: true,
    });
    try {
      await installMediaProbe(page);
      const viewer = new ChannelPage(page);
      await viewer.goto(SERVER, 'general');
      await viewer.selectChannel('voice');
      await alice.selectChannel('voice');
      await expect(
        alicePage.locator('main').getByText('e2e_bob', { exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await alicePage.locator('main').getByTitle('Share screen').click();
      await page
        .locator('main')
        .getByTitle(/click to pop out/)
        .click({ timeout: 30_000 });

      const pane = page.getByRole('region', { name: /^Screen Share/ });
      const video = pane.locator('video');
      const header = pane.locator('[data-pane-header]');
      const hidden = () => expect(header).toHaveCSS('opacity', '0');
      const shown = () => expect(header).toHaveCSS('opacity', '1');
      const centerOf = async (target: Locator) => {
        const box = await target.boundingBox();
        if (!box) throw new Error('not laid out');
        return [box.x + box.width / 2, box.y + box.height / 2] as const;
      };

      // The video fills the pane from its top edge, header up or not.
      await page.mouse.move(...(await centerOf(video)));
      await shown();
      const before = await video.boundingBox();
      await hidden(); // after 2 s still
      expect(await video.boundingBox(), 'video, header hidden').toEqual(before);
      const paneBox = await pane.boundingBox();
      expect((before?.y ?? 0) - (paneBox?.y ?? 0)).toBeLessThanOrEqual(1);

      // Taps by position, as the hidden controls take no pointer events.
      const volume = pane.getByRole('slider');
      const onVolume = await centerOf(volume);
      await page.touchscreen.tap(...onVolume);
      await shown();
      await expect(volume, 'first tap only reveals').toHaveValue('0');
      await page.touchscreen.tap(...onVolume);
      await expect(volume, 'second tap acts').not.toHaveValue('0');

      await page.touchscreen.tap(...(await centerOf(video)));
      await hidden();
      const onClose = await centerOf(pane.getByLabel(/^Close/));
      await page.touchscreen.tap(...onClose);
      await shown();
      await expect(pane, 'first tap only reveals').toBeVisible();
      await page.touchscreen.tap(...onClose);
      await expect(pane, 'second tap closes').toHaveCount(0);

      await page.locator('main').getByTitle('Disconnect').first().click();
      await alicePage.locator('main').getByTitle('Disconnect').click();
    } finally {
      await context.close();
    }
  });

  // ---- Chapter: Soundboard ----
  await chapter(alicePage, testInfo, 'Soundboard', async () => {
    await alice.selectServer(SERVER);
    await alicePage.getByLabel('Server settings').click();
    await alicePage.getByRole('button', { name: 'Soundboard' }).click();
    await expect(
      alicePage.getByRole('heading', { name: 'Soundboard', exact: true }),
    ).toBeVisible();
  });

  await aliceCtx.close();
  await bobCtx.close();
  reportFailures();
});
