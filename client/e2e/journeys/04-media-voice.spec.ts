/**
 * Journey 4: Media & Voice
 *
 * Tests file attachments in chat, and that two peers in a voice channel
 * exchange end-to-end encrypted audio that each side decrypts and decodes.
 *
 * Depends on Journey 1 (alice and bob registered, server + channels exist).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import {
  inboundDelta,
  installMediaProbe,
  measureRemoteAudio,
  readMedia,
} from '../pages/VoiceMedia';
import { chapter, createContext, reportFailures, softStep } from './helpers';

const SERVER = 'Test Server';
const ts = () => `${Date.now()}`;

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

  const alice = new ChannelPage(alicePage);
  const bob = new ChannelPage(bobPage);

  // ---- Chapter: File Attachments ----
  await chapter(alicePage, testInfo, 'File Attachments', async () => {
    await alice.goto(SERVER, 'general');

    // Wait for E2EE channel key setup before attaching files — the attach
    // button is disabled while encryption is pending.
    await expect(alicePage.getByTitle('Attach files')).toBeEnabled({
      timeout: 15_000,
    });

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
    ).toBeVisible({ timeout: 15_000 });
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
      ).toBeVisible({ timeout: 15_000 });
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
    ).not.toBeVisible({ timeout: 10_000 });
    await expect(
      bobPage.locator('main').getByText('e2e_alice', { exact: true }),
    ).toHaveCount(0, { timeout: 15_000 });

    await bobPage.locator('main').getByTitle('Disconnect').click();
    await expect(
      bobPage.locator('main').getByText('Encrypted', { exact: true }),
    ).not.toBeVisible({ timeout: 10_000 });
  });

  // ---- Chapter: Soundboard ----
  await chapter(alicePage, testInfo, 'Soundboard', async () => {
    await alice.selectServer(SERVER);
    await alicePage.getByLabel('Server settings').click();
    await alicePage.getByRole('button', { name: 'Soundboard' }).click();
    await expect(alicePage.getByText(/soundboard/i)).toBeVisible({
      timeout: 5_000,
    });
  });

  await aliceCtx.close();
  await bobCtx.close();
  reportFailures();
});
