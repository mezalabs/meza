/**
 * Journey 17: Closing the image viewer
 *
 * A click or tap beside the photo closes the viewer, as Escape and its close
 * button do. A portrait photo is the hard case on a wide window: its element
 * once spanned the window with the photo letterboxed inside, so clicks beside
 * it landed on the image and did nothing.
 *
 * Depends on the actors setup project (bob is in Test Server).
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { openOnPhone } from '../pages/Shell';
import { boxOf, createContext, PHONE } from './helpers';

/** A portrait PNG, larger than either viewport. */
async function portraitPng(page: Page): Promise<Buffer> {
  const url = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1500;
    canvas.height = 3000;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas context');
    ctx.fillStyle = 'teal';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  });
  return Buffer.from(url.split(',')[1], 'base64');
}

/** Post a picture in the open channel, and return its thumbnail button. */
async function postPicture(
  page: Page,
  channel: ChannelPage,
  send: () => Promise<void>,
) {
  const name = `portrait-${Date.now()}.png`;
  await expect(page.getByTitle('Attach files')).toBeEnabled();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTitle('Attach files').click();
  await (await chooser).setFiles({
    name,
    mimeType: 'image/png',
    buffer: await portraitPng(page),
  });
  await expect(
    page.getByRole('list', { name: 'Attachments' }).locator('img'),
  ).toBeVisible();
  await send();
  const thumbnail = channel.messageList.getByRole('button', {
    name: `View ${name} in image viewer`,
  });
  await expect(thumbnail.locator('img').last()).toBeVisible({
    timeout: 30_000,
  });
  return { name, thumbnail };
}

test('Journey 17: Closing the image viewer with a mouse', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { context, page } = await createContext(browser, 'bob');
  try {
    const bob = new ChannelPage(page);
    await bob.goto('Test Server', 'general');
    const { name, thumbnail } = await postPicture(page, bob, () =>
      bob.composer.press('Enter'),
    );
    const viewer = page.getByRole('dialog', { name: `Viewing ${name}` });
    const photo = viewer.getByRole('img', { name });

    await thumbnail.click();
    await expect(photo).toBeVisible();
    const box = await boxOf(photo);
    const middle = box.y + box.height / 2;
    const inside = { x: box.x + 20, y: middle };
    const beside = { x: box.x - 40, y: middle };

    await test.step('the photo keeps its shape', async () => {
      expect(box.width / box.height).toBeCloseTo(0.5, 1);
    });

    await test.step('a click on the photo leaves it open', async () => {
      await page.mouse.click(inside.x, inside.y);
      await expect(viewer).toBeVisible();
    });

    await test.step('so do drags that cross its edge or the backdrop', async () => {
      const far = { x: beside.x - 100, y: middle };
      for (const [from, to] of [
        [inside, beside],
        [beside, inside],
        [beside, far],
      ]) {
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 5 });
        await page.mouse.up();
        await expect(viewer).toBeVisible();
      }
    });

    await test.step('a click beside it closes it and returns focus', async () => {
      await page.mouse.click(beside.x, beside.y);
      await expect(viewer).toBeHidden();
      await expect(thumbnail).toBeFocused();
    });

    await test.step('so does one below it, where the bottom bar lies', async () => {
      await thumbnail.click();
      await expect(viewer).toBeVisible();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height + 20);
      await expect(viewer).toBeHidden();
    });

    await test.step('as Escape does', async () => {
      await thumbnail.click();
      await expect(viewer).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(viewer).toBeHidden();
      await expect(thumbnail).toBeFocused();
    });
  } finally {
    await context.close();
  }
});

test('Journey 17: Closing the image viewer on a phone', async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, page } = await createContext(browser, 'bob', PHONE);
  try {
    const bob = new ChannelPage(page);
    await openOnPhone(page, 'general');
    await bob.waitForEncryption();
    const { name, thumbnail } = await postPicture(page, bob, () =>
      bob.sendButton.tap(),
    );
    const viewer = page.getByRole('dialog', { name: `Viewing ${name}` });
    const photo = viewer.getByRole('img', { name });

    await thumbnail.tap();
    await expect(photo).toBeVisible();
    const box = await boxOf(photo);
    const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const above = { x: centre.x, y: box.y - 30 };

    await test.step('a tap on the photo leaves it open', async () => {
      await page.touchscreen.tap(centre.x, centre.y);
      await expect(viewer).toBeVisible();
    });

    await test.step('so does a pinch that ends beside it', async () => {
      const cdp = await context.newCDPSession(page);
      const touch = (
        type: 'touchStart' | 'touchMove' | 'touchEnd',
        ...touchPoints: { x: number; y: number; id: number }[]
      ) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
      const one = { ...above, id: 1 };
      await touch('touchStart', one);
      await touch('touchStart', one, { ...centre, id: 2 });
      for (const dy of [20, 40, 60])
        await touch('touchMove', one, {
          x: centre.x,
          y: centre.y + dy,
          id: 2,
        });
      await touch('touchEnd', one);
      await touch('touchEnd');
      await cdp.detach();
      // Chrome can swallow the click of a tap right after a pinch, and a late
      // click from the pinch itself would show here.
      await page.waitForTimeout(500);
      await expect(viewer).toBeVisible();
    });

    await test.step('a tap beside it closes only the viewer', async () => {
      await page.touchscreen.tap(above.x, above.y);
      await expect(viewer).toBeHidden();
      await expect(thumbnail).toBeVisible();
    });

    await test.step('and Back still closes it, then the channel', async () => {
      await thumbnail.tap();
      await expect(viewer).toBeVisible();
      await page.goBack();
      await expect(viewer).toBeHidden();
      await expect(thumbnail).toBeVisible();
      await page.goBack();
      await expect(thumbnail).toBeHidden();
    });
  } finally {
    await context.close();
  }
});
