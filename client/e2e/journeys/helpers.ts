import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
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

const failures: StepFailure[] = [];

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
    failures.push({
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
    failures.push({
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
  if (failures.length === 0) return;
  const summary = failures.map((f) => `  - ${f.step}: ${f.error}`).join('\n');
  // Reset for next journey
  const count = failures.length;
  failures.length = 0;
  throw new Error(`${count} step(s) failed:\n${summary}`);
}

// ---------------------------------------------------------------------------
// Multi-user context management
// ---------------------------------------------------------------------------

/**
 * Create a new browser context and page, restoring `.auth/{name}.json` if a
 * journey saved one. That snapshot holds localStorage and the whole
 * `meza-crypto` IndexedDB, which Playwright writes back before the app loads.
 * The session wrapping key in sessionStorage, which storageState never
 * covers, comes from `.auth/{name}-session.json`.
 */
export async function createContext(
  browser: Browser,
  name: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const authFile = `.auth/${name}.json`;
  const sessionFile = `.auth/${name}-session.json`;
  const hasAuth = fs.existsSync(authFile);
  const context = await browser.newContext(
    hasAuth ? { storageState: authFile } : undefined,
  );
  labelContext(context, name);
  const page = await context.newPage();

  if (hasAuth && fs.existsSync(sessionFile)) {
    const { sk } = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
    // Once per tab, as sessionStorage survives reloads. Seeding it on every
    // load would put this old key back over the one a later login in the
    // same tab installs, and the reload after that login would fail to
    // unwrap meza-mk ("Sign in to restore this tab.").
    if (sk) {
      await page.addInitScript((value: string) => {
        if (sessionStorage.getItem('meza-e2e:sk-seeded')) return;
        sessionStorage.setItem('meza-e2e:sk-seeded', '1');
        sessionStorage.setItem('meza-sk', value);
      }, sk);
    }
  }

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
  fs.mkdirSync('.auth', { recursive: true });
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
  fs.writeFileSync(`.auth/${name}-session.json`, JSON.stringify({ sk }));
}
