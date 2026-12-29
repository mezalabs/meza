import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type TestInfo,
  test,
} from '@playwright/test';
import {
  DB_NAME,
  STORE_KEY_BUNDLE,
} from '../../packages/core/src/crypto/storage';
import { labelContext } from '../fixtures';

// ---------------------------------------------------------------------------
// Failure tracking
// ---------------------------------------------------------------------------

type StepFailure = {
  step: string;
  error: string;
  screenshot?: string;
};

// Per test: a journey that throws before reportFailures() must not hand its
// failures to the next journey in the same worker.
const failuresByTest = new WeakMap<TestInfo, StepFailure[]>();

function failures(): StepFailure[] {
  const info = test.info();
  let list = failuresByTest.get(info);
  if (!list) {
    list = [];
    failuresByTest.set(info, list);
  }
  return list;
}

/**
 * Chapter — a group of dependent steps. If any step within the chapter's
 * callback throws, the error is captured (with a screenshot) and the rest
 * of the chapter is skipped. Execution continues to the next chapter.
 */
export async function chapter(
  page: Page,
  testInfo: TestInfo,
  name: string,
  fn: () => Promise<void>,
) {
  await testInfo.attach(`chapter: ${name}`, {
    contentType: 'text/plain',
    body: `Starting chapter: ${name}`,
  });
  try {
    await fn();
  } catch (err) {
    const screenshotDir = path.join(testInfo.outputDir, 'screenshots');
    fs.mkdirSync(screenshotDir, { recursive: true });
    const screenshotPath = path.join(
      screenshotDir,
      `${name.replace(/\W+/g, '-')}-${Date.now()}.png`,
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    failures().push({
      step: `[chapter] ${name}`,
      error: message,
      screenshot: screenshotPath,
    });
    await testInfo.attach(`FAILED: ${name}`, {
      contentType: 'text/plain',
      body: message,
    });
  }
}

/**
 * Soft step — an independent edge-case check. If it fails, the error is
 * captured and execution continues without affecting subsequent steps.
 */
export async function softStep(
  page: Page,
  testInfo: TestInfo,
  name: string,
  fn: () => Promise<void>,
) {
  try {
    await fn();
  } catch (err) {
    const screenshotDir = path.join(testInfo.outputDir, 'screenshots');
    fs.mkdirSync(screenshotDir, { recursive: true });
    const screenshotPath = path.join(
      screenshotDir,
      `${name.replace(/\W+/g, '-')}-${Date.now()}.png`,
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    failures().push({
      step: `[soft] ${name}`,
      error: message,
      screenshot: screenshotPath,
    });
    await testInfo.attach(`SOFT FAIL: ${name}`, {
      contentType: 'text/plain',
      body: message,
    });
  }
}

/**
 * Call at the end of each journey. If any chapters or soft steps failed,
 * throws a summary error so the overall test reports failure.
 */
export function reportFailures() {
  const list = failures();
  if (list.length === 0) return;
  const summary = list.map((f) => `  - ${f.step}: ${f.error}`).join('\n');
  const count = list.length;
  list.length = 0;
  throw new Error(`${count} step(s) failed:\n${summary}`);
}

/** Where an element is on screen; throws if it isn't laid out. */
export async function boxOf(target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error('not laid out');
  return box;
}

// ---------------------------------------------------------------------------
// Multi-user context management
// ---------------------------------------------------------------------------

/** A phone: what journeys that check the mobile layout pass createContext. */
export const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
};

/**
 * Open a browser context and page signed in as `name`, from the session the
 * actors setup project saved: `.auth/{name}.json` holds localStorage and the
 * whole `meza-crypto` IndexedDB, which Playwright writes back before the app
 * loads, and `.auth/{name}-session.json` the session wrapping key from
 * sessionStorage, which storageState never covers.
 *
 * Throws when that session is missing rather than opening a signed-out
 * context, which would fail much later on a sign-up screen.
 */
export async function createContext(
  browser: Browser,
  name: string,
  options: BrowserContextOptions = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const authFile = `.auth/${name}.json`;
  const sessionFile = `.auth/${name}-session.json`;
  for (const file of [authFile, sessionFile]) {
    if (!fs.existsSync(file))
      throw new Error(
        `No saved session for ${name} (${file}). The actors setup project ` +
          'saves it: run without --no-deps, or see why setup failed.',
      );
  }
  const context = await browser.newContext({
    ...options,
    storageState: authFile,
  });
  labelContext(context, name);
  const page = await context.newPage();

  const { sk } = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
  // Once per tab, as sessionStorage survives reloads. Seeding it on every
  // load would put this old key back over the one a later login in the
  // same tab installs, and the reload after that login would fail to
  // unwrap meza-mk ("Sign in to restore this tab.").
  await page.addInitScript((value: string) => {
    if (sessionStorage.getItem('meza-e2e:sk-seeded')) return;
    sessionStorage.setItem('meza-e2e:sk-seeded', '1');
    sessionStorage.setItem('meza-sk', value);
  }, sk);

  return { context, page };
}

/**
 * Open a signed-out browser context and page: a new device, or a user a
 * test registers itself. `label` names it in e2eeConsole reports.
 */
export async function createFreshContext(
  browser: Browser,
  label: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  labelContext(context, label);
  const page = await context.newPage();
  return { context, page };
}

/**
 * Save a browser context's session to `.auth/{name}.json` and
 * `.auth/{name}-session.json`, for createContext to restore.
 *
 * The IndexedDB has to come along whole. Since #258 the signed-in state is
 * the `origin-auth/v1` row in `key-bundle`, hash-bound to the tokens in
 * localStorage; tokens without that row boot signed out, on the sign-up
 * screen. Snapshotting the database rather than chosen rows also keeps the
 * restore on the app's own schema whenever storage.ts changes it.
 */
export async function saveAuth(
  context: BrowserContext,
  name: string,
): Promise<void> {
  // Sessions and keys: keep them to this user.
  fs.mkdirSync('.auth', { recursive: true, mode: 0o700 });
  const page = context.pages()[0];
  if (!page) throw new Error(`saveAuth(${name}): the context has no page`);

  // Fail here, at the cause, rather than on a sign-up screen in a later
  // journey.
  const { rows, sk } = await page.evaluate(
    async ({ dbName, store }) => {
      const rows = await new Promise<string[]>((resolve, reject) => {
        const req = indexedDB.open(dbName); // the app's version, never ours
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(store)) {
            db.close();
            resolve([]);
            return;
          }
          const keys = db.transaction(store).objectStore(store).getAllKeys();
          keys.onsuccess = () => {
            db.close();
            resolve(keys.result.map(String));
          };
          keys.onerror = () => reject(keys.error);
        };
      });
      return { rows, sk: sessionStorage.getItem('meza-sk') };
    },
    { dbName: DB_NAME, store: STORE_KEY_BUNDLE },
  );
  for (const id of ['origin-auth/v1', 'current']) {
    if (!rows.includes(id))
      throw new Error(
        `saveAuth(${name}): ${DB_NAME}/${STORE_KEY_BUNDLE} has no '${id}' row`,
      );
  }
  if (!sk) throw new Error(`saveAuth(${name}): no meza-sk in sessionStorage`);

  await context.storageState({ path: `.auth/${name}.json`, indexedDB: true });
  fs.chmodSync(`.auth/${name}.json`, 0o600);
  fs.writeFileSync(`.auth/${name}-session.json`, JSON.stringify({ sk }), {
    mode: 0o600,
  });
}

/**
 * Import the app's own `@meza/core`, the module instance the page runs, so
 * calls go through its signed-in client. Vite serves main.tsx with the bare
 * `@meza/core` specifier rewritten to the module's URL; importing that same
 * URL returns the live instance rather than a second copy.
 */
export async function coreUrl(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const source = await (await fetch('/src/main.tsx')).text();
    const match = source.match(
      /from\s*["']([^"']*\/core\/src\/index\.ts[^"']*)["']/,
    );
    if (!match) throw new Error('main.tsx has no @meza/core import');
    return match[1];
  });
}

/** Create a text channel in `server` through the page's own client. */
export async function createTextChannel(
  page: Page,
  server: string,
  name: string,
): Promise<{ serverId: string; channelId: string }> {
  const url = await coreUrl(page);
  return page.evaluate(
    async ({ u, server, name }) => {
      const core = await import(/* @vite-ignore */ u);
      const s = Object.values(core.useServerStore.getState().servers).find(
        (x) => (x as { name: string }).name === server,
      ) as { id: string };
      const channel = await core.createChannel(s.id, name);
      return { serverId: s.id, channelId: channel.id as string };
    },
    { u: url, server, name },
  );
}
