/**
 * Journey 15: Back from another app, on a phone
 *
 * Pictures cut off while the app was away load once it is back, rather than
 * staying broken for good: an <img> never retries on its own.
 *
 * Depends on the actors setup project (alice and bob are in Test Server).
 */

import type { Locator, Page, Route } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { dropOn, RED_PNG } from '../pages/FileDrop';
import { openOnPhone, settingsButton } from '../pages/Shell';
import {
  coreUrl,
  createContext,
  PHONE,
  reportFailures,
  softStep,
} from './helpers';

const SERVER = 'Test Server';

/** What the system does on the way out and back: hide, then show the page. */
async function leaveAndComeBack(page: Page) {
  for (const state of ['hidden', 'visible']) {
    await page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => s,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  }
}

/** How many of these pictures have loaded, rather than failed or not yet. */
function countLoaded(pictures: Locator): Promise<number> {
  return pictures.evaluateAll(
    (imgs: HTMLImageElement[]) =>
      imgs.filter((img) => img.complete && img.naturalWidth > 0).length,
  );
}

/** Give the page's current server a custom emoji; returns how text names it. */
async function createEmoji(page: Page, name: string): Promise<string> {
  const id = await page.evaluate(
    async ({ u, name, server, png }) => {
      const core = await import(/* @vite-ignore */ u);
      const servers = Object.values(core.useServerStore.getState().servers) as {
        id: string;
        name: string;
      }[];
      const serverId = servers.find((s) => s.name === server)?.id;
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const file = new File([bytes], `${name}.png`, { type: 'image/png' });
      const { attachmentId } = await core.uploadFile(
        file,
        core.UploadPurpose.SERVER_EMOJI,
      );
      const emoji = await core.createEmoji(name, attachmentId, serverId);
      return emoji.id as string;
    },
    { u: await coreUrl(page), name, server: SERVER, png: RED_PNG },
  );
  return `<:${name}:${id}>`;
}

test('Journey 15: Back from another app, on a phone', async ({ browser }) => {
  test.setTimeout(120_000);

  await test.step('alice has a profile picture and a custom emoji', async () => {
    const { context, page } = await createContext(browser, 'alice');
    try {
      const alice = new ChannelPage(page);
      await alice.goto(SERVER, 'general');
      // Settings → Profile; a new picture waits for Save like any edit.
      await settingsButton(page).click();
      await page.getByRole('button', { name: 'Profile', exact: true }).click();
      await page.getByTestId('profile-avatar-input').setInputFiles({
        name: 'avatar.png',
        mimeType: 'image/png',
        buffer: Buffer.from(RED_PNG, 'base64'),
      });
      await page.getByRole('button', { name: 'Crop', exact: true }).click();
      await expect(
        page.getByRole('progressbar', { name: 'Uploading' }),
      ).toHaveCount(0, { timeout: 30_000 });
      const unsaved = page.getByRole('region', { name: 'Unsaved changes' });
      await unsaved.getByRole('button', { name: 'Save Changes' }).click();
      await expect(unsaved).toHaveCount(0);
      await alice.selectChannel('general');
      const name = `resume${Date.now()}`;
      const emoji = await createEmoji(page, name);
      const text = `with a picture ${Date.now()}`;
      await alice.sendMessage(`${text} ${emoji}`);
      const message = alice.messageContainer(text);
      const messageId = await message.getAttribute('data-message-id');
      await page.evaluate(
        async ({ u, messageId, emoji }) => {
          const core = await import(/* @vite-ignore */ u);
          const { byChannel } = core.useMessageStore.getState() as {
            byChannel: Record<string, { id: string }[]>;
          };
          const channelId = Object.keys(byChannel).find((id) =>
            byChannel[id].some((m) => m.id === messageId),
          );
          await core.addReaction(channelId, messageId, emoji);
        },
        { u: await coreUrl(page), messageId, emoji },
      );
      // The emoji shows in the text and in the reaction.
      await expect(alice.emoji(`:${name}:`, message)).toHaveCount(2);
    } finally {
      await context.close();
    }
  });

  // Bob reads it: alice's own session would show the picture saved with
  // her login, from before she set it.
  const { context, page } = await createContext(browser, 'bob', PHONE);
  try {
    const list = page.getByTestId('message-list');
    const media = 'img[src*="/media/"]';
    const pictures = list.locator(media);
    // Alice's picture, her emoji and its reaction.
    const newest = list.locator('[data-message-id]').last().locator(media);
    const loaded = () => countLoaded(newest);

    await test.step('the pictures are cut off while the app is away', async () => {
      // The system drops downloads in flight when the app leaves the front,
      // and the network is not back yet for a moment after it returns.
      await page.route(/\/media\//, (route) =>
        route.abort('internetdisconnected'),
      );
      const tried = page.waitForRequest(/\/media\/\w+\/thumb/);
      await openOnPhone(page, 'general');
      await expect(page.getByTestId('message-list')).toContainText(
        'with a picture',
      );
      await tried;
      // Failed: the initial or the emoji's name shows, not a broken picture.
      await expect(pictures).toHaveCount(0);
    });

    await test.step('back in front: they load', async () => {
      await page.unroute(/\/media\//);
      await leaveAndComeBack(page);
      await expect.poll(loaded).toBe(3);
    });

    await test.step('a picture that loaded stays when the app leaves again', async () => {
      // Not cached, and the network not back yet on this return: a new
      // element would fail, and the picture turn back into the initial.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.route(/\/media\//, (route) =>
        route.abort('internetdisconnected'),
      );
      await leaveAndComeBack(page);
      await page.waitForTimeout(500);
      expect(await loaded()).toBe(3);
    });

    await test.step('cut off, but only told so once back: they load', async () => {
      await page.goto('about:blank');
      await page.unroute(/\/media\//);
      let away = true;
      const held: Route[] = [];
      await page.route(/\/media\//, (route) => {
        if (!away) return route.continue();
        held.push(route);
      });
      await openOnPhone(page, 'general');
      await expect(newest).toHaveCount(3);
      await expect.poll(() => held.length).toBeGreaterThan(1);
      await leaveAndComeBack(page);
      // Not unroute, which would let the held ones through.
      away = false;
      for (const route of held) await route.abort();
      await expect.poll(loaded).toBe(3);
    });
  } finally {
    await context.close();
  }
});

test('Journey 15: Pictures cut off elsewhere load when back', async ({
  browser,
  e2eeConsole,
}, testInfo) => {
  test.setTimeout(120_000);
  // What cutting off a photo's encrypted bytes logs.
  e2eeConsole.allow(/(Thumbnail fetch|Viewer decrypt) failed .*ConnectError/);

  const { context, page } = await createContext(browser, 'alice');
  try {
    const alice = new ChannelPage(page);
    const id = Date.now();
    const name = `cutoff${id}`;
    const photo = `photo-${id}.png`;
    // Every way a picture comes: by URL, or a photo's encrypted bytes.
    const downloads = /\/media\/|MediaService\/GetDownloadURL/;

    /** Load the app with no picture getting through. */
    const openCutOff = async () => {
      // Off the app first: Chromium keeps pictures it shows in memory.
      await page.goto('about:blank');
      await page.route(downloads, (route) => route.abort());
      await alice.goto(SERVER, 'general');
    };
    const comeBack = async () => {
      await page.unroute(downloads);
      await leaveAndComeBack(page);
    };
    // Tried and failed: a name or a gap shows, not a broken picture.
    const expectBroken = (scope: Page | Locator) =>
      expect(scope.locator('img[src*="/media/"]')).toHaveCount(0);
    const expectLoaded = (img: Locator, count = 1) =>
      expect.poll(() => countLoaded(img)).toBe(count);

    await test.step('alice posts a photo and has a custom emoji', async () => {
      await alice.goto(SERVER, 'general');
      await createEmoji(page, name);
      await dropOn(alice.messageList, [
        { file: photo, type: 'image/png', base64: RED_PNG },
      ]);
      await alice.sendMessage(`photo ${id}`);
      await expectLoaded(alice.messageList.getByAltText(photo));
      // A load starts from the emoji cache, written on a 1 s debounce.
      await expect
        .poll(() =>
          page.evaluate(() => localStorage.getItem('meza:emoji-cache')),
        )
        .toContain(name);
    });

    await softStep(
      page,
      testInfo,
      'a photo in a message, and in the viewer',
      async () => {
        await openCutOff();
        const tile = page.getByRole('button', {
          name: `View ${photo} in image viewer`,
        });
        await expect(tile.getByText('Decrypt failed')).toBeVisible();
        await tile.click();
        const viewer = page.getByRole('dialog');
        await expect(viewer.getByText('Decrypt failed')).toBeVisible();
        await comeBack();
        await expectLoaded(viewer.getByAltText(photo));
        await expectLoaded(alice.messageList.getByAltText(photo));
      },
    );

    await softStep(
      page,
      testInfo,
      'an emoji in the picker and its preview',
      async () => {
        await openCutOff();
        await page.getByRole('button', { name: 'Insert emoji' }).click();
        const picker = page.getByRole('dialog');
        await picker.getByRole('searchbox', { name: /search/i }).fill(name);
        const cell = picker.getByRole('gridcell', { name: `:${name}:` });
        await cell.hover();
        await expectBroken(picker);
        await comeBack();
        await expectLoaded(alice.emoji(`:${name}:`, picker), 2);
      },
    );

    await softStep(page, testInfo, 'an emoji in the autocomplete', async () => {
      await openCutOff();
      await alice.composer.pressSequentially(`:${name}`);
      const option = page.getByRole('button', { name: `:${name}:` });
      await expect(option).toBeVisible();
      await expectBroken(option);
      await comeBack();
      await expectLoaded(alice.emoji(`:${name}:`, option));
    });

    await softStep(
      page,
      testInfo,
      'an emoji in the server settings',
      async () => {
        await openCutOff();
        await page.getByLabel('Server settings').click();
        await page
          .locator('nav[aria-label="Server settings sections"]')
          .getByText('Emojis')
          .click();
        await expect(
          page.getByText(`:${name}:`, { exact: true }),
        ).toBeVisible();
        await expectBroken(page);
        await comeBack();
        await expectLoaded(page.getByAltText(`:${name}:`));
      },
    );
  } finally {
    await context.close();
  }
  reportFailures();
});
