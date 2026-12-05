import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  type BrowserContext,
  test as base,
  expect,
  type Page,
} from '@playwright/test';
import type {} from './fixture/page';

const origin = 'http://127.0.0.1:19243'; // routed inside this context, no listening server
const root = resolve(
  import.meta.dirname,
  '../../node_modules/.ownership-proof',
);
const test = base.extend<{ tabs: [Page, Page] }>({
  tabs: async ({ context }, use) => {
    await context.route(`${origin}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/')
        await route.fulfill({
          contentType: 'text/html',
          body: readFileSync(resolve(root, 'index.html')),
        });
      else if (/^\/assets\/[\w-]+\.js$/.test(path))
        await route.fulfill({
          contentType: 'application/javascript',
          body: readFileSync(resolve(root, `.${path}`)),
        });
      else await route.abort();
    });
    const pages: [Page, Page] = [
      await context.newPage(),
      await context.newPage(),
    ];
    for (const page of pages) await page.goto(origin);
    await pages[0].evaluate(async () => {
      await window.proof.restore();
      await window.proof.login('first');
    });
    expect(await pages[1].evaluate(() => window.proof.restore())).toBe(
      'active',
    );
    await use(pages);
  },
});
// The exchange is held only after the send claim has actually committed.
async function gate(context: BrowserContext) {
  let received!: () => void, release!: (code: number) => void;
  const entered = new Promise<void>((r) => {
    received = r;
  });
  const status = new Promise<number>((r) => {
    release = r;
  });
  let count = 0;
  await context.route(`${origin}/exchange`, async (route) => {
    count++;
    received();
    await route.fulfill({ status: await status, body: '{}' });
  });
  return { entered, release, count: () => count };
}
async function reload(page: Page) {
  await page.reload();
  return page.evaluate(() => window.proof.restore());
}
test('two independent pages spend one claim and restore the same rotation', async ({
  tabs: [a, b],
  context,
}) => {
  const g = await gate(context);
  const first = a.evaluate(() => window.proof.refresh());
  await g.entered;
  const second = b.evaluate(() => window.proof.refresh());
  await b.waitForFunction(() => document.body.dataset.role === 'wait');
  g.release(200);
  expect(await Promise.all([first, second])).toEqual(['active', 'active']);
  expect(g.count()).toBe(1);
  for (const page of [a, b]) {
    expect(await reload(page)).toBe('active');
    expect(
      await page.evaluate(() => window.proof.matches('next', 'first')),
    ).toBe(true);
  }
});
for (const status of [200, 401]) {
  test(`replacement supersedes a held ${status} completion`, async ({
    tabs: [a, b],
    context,
  }) => {
    const g = await gate(context);
    const pending = a.evaluate(() => window.proof.refresh());
    await g.entered;
    await b.evaluate(() => window.proof.login('other'));
    g.release(status);
    expect(await pending).toBe('denied');
    expect(g.count()).toBe(1);
    expect(await reload(a)).toBe('active');
    expect(await a.evaluate(() => window.proof.matches('other', 'other'))).toBe(
      true,
    );
  });
}
test('a closed claimant cannot be stolen; explicit login recovers', async ({
  tabs: [a, b],
}) => {
  expect(await a.evaluate(() => window.proof.refresh('reserve-only'))).toBe(
    'reserved',
  );
  await a.close();
  for (let i = 0; i < 2; i++)
    expect(await b.evaluate(() => window.proof.refresh('bounded-wait'))).toBe(
      'stalled',
    );
  await b.evaluate(() => window.proof.login('other'));
  expect(await reload(b)).toBe('active');
  expect(await b.evaluate(() => window.proof.matches('other', 'other'))).toBe(
    true,
  );
});
test('an interrupted multi-slot write denies restore and protected work', async ({
  tabs: [a, b],
}) => {
  expect(await a.evaluate(() => window.proof.interruptedLogin())).toBe(true);
  expect(await b.evaluate(() => window.proof.refresh('reserve-only'))).toBe(
    'denied',
  );
  expect(await reload(b)).toBe('recovery');
  await b.evaluate(() => window.proof.login('other'));
  expect(await reload(a)).toBe('active');
  expect(await a.evaluate(() => window.proof.matches('other', 'other'))).toBe(
    true,
  );
});
test('a pair-only checkpoint from an upgraded login is not a committed snapshot', async ({
  tabs: [a, b],
  context,
}) => {
  await a.evaluate(() => window.proof.metadata(true)); // pre-rotation IDB, as at saveAuth
  const g = await gate(context);
  g.release(200);
  expect(await a.evaluate(() => window.proof.refresh())).toBe('active');
  expect(await reload(b)).toBe('active'); // intact new pair AND new metadata
  // Same persistence image as retaining saved IDB and checkpointing just the two LS slots.
  await a.evaluate(() => window.proof.metadata(false));
  expect(await reload(b)).toBe('recovery');
});
