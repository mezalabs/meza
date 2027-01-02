/**
 * Journey 23: Viewer notices belong to one stream
 *
 * A streamer hears a viewer open and close their stream while it is live.
 * Once it has ended, a viewer still on its pane can close it, or leave the
 * call, without a sound on the streamer's side: the notices are about that
 * one share. An ended pane stays ended when the streamer shares again, until
 * the viewer chooses to watch the new share.
 *
 * Depends on the actors setup project (alice and bob are in Test Server,
 * which has a voice channel).
 */

import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { installSoundProbe, soundCount } from '../pages/Sounds';
import { installFakeScreen, installMediaProbe } from '../pages/VoiceMedia';
import { createContext } from './helpers';

const SERVER = 'Test Server';
/** A viewer notice sounds at most once per 2 s; wait this long between joins. */
const JOIN_COOLDOWN_MS = 2_100;
/** Time for a leave notice (deferred 100 ms) to reach bob and sound. */
const QUIET_MS = 1_500;
type Notice = 'stream-join' | 'stream-leave';

test('Journey 23: Viewer notices belong to one stream', async ({ browser }) => {
  test.setTimeout(180_000);
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );
  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  await installMediaProbe(bobPage);
  await installMediaProbe(alicePage);
  await installFakeScreen(bobPage);
  await installSoundProbe(bobPage);

  const bob = new ChannelPage(bobPage);
  const alice = new ChannelPage(alicePage);
  const pane = alicePage.getByRole('region', { name: /^Screen Share/ });
  const heard = (name: Notice) => soundCount(bobPage, name);
  const expectHeard = (name: Notice, count: number, message: string) =>
    expect.poll(() => heard(name), { message }).toBe(count);
  /** Do `action`, then require that no leave notice sounds for a while. */
  const expectNoLeave = async (
    action: () => Promise<void>,
    message: string,
  ) => {
    const before = await heard('stream-leave');
    await action();
    await bobPage.waitForTimeout(QUIET_MS);
    expect(await heard('stream-leave'), message).toBe(before);
  };
  const share = () =>
    bobPage.locator('main').getByTitle('Share screen').click();
  const stopSharing = () =>
    bobPage.locator('main').getByTitle('Stop sharing').click();
  /** Close a playing pane by its header, which a hover brings up. */
  const closePane = async () => {
    await pane.locator('video').hover();
    await pane.getByLabel(/^Close/).click();
  };
  /** Close an ended pane by its own Close button. */
  const closeEndedPane = async () => {
    await pane.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(pane).toHaveCount(0);
  };
  const watchNew = pane.getByRole('button', { name: 'Watch new stream' });
  const popOut = () =>
    alicePage
      .locator('main')
      .getByTitle(/'s screen — click to pop out/)
      .click({ timeout: 30_000 });

  try {
    await bob.goto(SERVER, 'general');
    await bob.joinVoice('voice');
    await alice.goto(SERVER, 'general');
    await alice.joinVoice('voice');
    await expect(
      bobPage.locator('main').getByText('e2e_alice', { exact: true }),
    ).toBeVisible({ timeout: 30_000 });

    await test.step('a live stream hears its viewer come and go', async () => {
      await share();
      await popOut();
      await expect(pane.locator('video')).toBeVisible({ timeout: 30_000 });
      await expectHeard('stream-join', 1, 'bob hears alice start watching');
      await closePane();
      await expect(pane).toHaveCount(0);
      await expectHeard('stream-leave', 1, 'bob hears alice stop watching');
    });

    await test.step('closing an ended stream tells the streamer nothing', async () => {
      await alicePage.waitForTimeout(JOIN_COOLDOWN_MS);
      await popOut();
      await expectHeard('stream-join', 2, 'bob hears alice watch again');
      await stopSharing();
      await expect(pane.getByText('Stream ended')).toBeVisible();
      // In place of the twenty minutes alice lingers on the ended stream.
      await alicePage.waitForTimeout(1_000);
      await expectNoLeave(
        closeEndedPane,
        'no leave notice for an ended stream',
      );
    });

    await test.step('an ended pane stays on its stream when he shares again', async () => {
      await share();
      await popOut();
      await expectHeard('stream-join', 3, 'bob hears alice join his new share');
      await stopSharing();
      await expect(pane.getByText('Stream ended')).toBeVisible();
      await alicePage.waitForTimeout(JOIN_COOLDOWN_MS);
      await share();
      await expect(watchNew).toBeVisible({ timeout: 30_000 });
      await expectNoLeave(
        closeEndedPane,
        'closing the old pane says nothing about the new stream',
      );
      expect(await heard('stream-join'), 'nor did the old pane join it').toBe(
        3,
      );
    });

    await test.step('watching a new share from an ended pane takes a choice', async () => {
      /** Bob ends his share and starts another; alice's pane shows ended. */
      const reshare = async () => {
        await stopSharing();
        await expect(pane.getByText('Stream ended')).toBeVisible();
        await alicePage.waitForTimeout(JOIN_COOLDOWN_MS);
        await share();
        await expect(watchNew).toBeVisible({ timeout: 30_000 });
      };
      await popOut();
      await expectHeard('stream-join', 4, 'alice opens the new share');

      // Opening the next share from its tile turns the ended pane to it.
      await reshare();
      await popOut();
      await expect(pane.locator('video')).toBeVisible({ timeout: 30_000 });
      await expectHeard('stream-join', 5, 'bob hears alice open it');

      // So does the pane's own button.
      await reshare();
      await watchNew.click();
      await expect(pane.locator('video')).toBeVisible({ timeout: 30_000 });
      await expectHeard('stream-join', 6, 'bob hears alice watch it');
      await closePane();
      await expectHeard('stream-leave', 2, 'and stop watching it');
    });

    await test.step('leaving the call after the stream ended is silent', async () => {
      await alicePage.waitForTimeout(JOIN_COOLDOWN_MS);
      await popOut();
      await expectHeard('stream-join', 7, 'alice watches once more');
      await stopSharing();
      await expect(pane.getByText('Stream ended')).toBeVisible();
      await expectNoLeave(
        () => alicePage.locator('main').getByTitle('Disconnect').click(),
        'no leave notice when alice hangs up',
      );
    });

    await bobPage.locator('main').getByTitle('Disconnect').click();
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
  }
});
