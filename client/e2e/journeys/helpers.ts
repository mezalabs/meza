import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import {
  CRYPTO_STORES,
  DB_NAME,
  DB_VERSION,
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
 * Create a new browser context and page. If a storage state file exists at
 * `.auth/{name}.json`, it will be loaded automatically. Also restores the
 * E2EE session (encrypted key bundle in IndexedDB) that Playwright's
 * storageState does not persist.
 */
export async function createContext(
  browser: Browser,
  name: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const authFile = `.auth/${name}.json`;
  const cryptoFile = `.auth/${name}-crypto.json`;
  const hasAuth = fs.existsSync(authFile);
  const context = await browser.newContext(
    hasAuth ? { storageState: authFile } : undefined,
  );
  labelContext(context, name);
  const page = await context.newPage();

  // Restore E2EE crypto state (master key → localStorage, key bundle → IndexedDB).
  // Playwright storageState persists localStorage/cookies but not IndexedDB.
  if (fs.existsSync(cryptoFile)) {
    const crypto = JSON.parse(fs.readFileSync(cryptoFile, 'utf-8'));

    // Restore encrypted master key blob to localStorage and session
    // wrapping key to sessionStorage on every page load.
    await page.addInitScript(
      ({ mk, sk }: { mk: string; sk: string }) => {
        localStorage.setItem('meza-mk', mk);
        if (sk) sessionStorage.setItem('meza-sk', sk);
      },
      { mk: crypto.mk, sk: crypto.sk },
    );

    // Write the encrypted key bundle to IndexedDB BEFORE the app loads.
    // Navigate to a static asset on the same origin (so IndexedDB is
    // accessible) without triggering the React SPA.
    if (crypto.kb) {
      await page.goto('/favicon.ico', { waitUntil: 'commit' });
      await page.evaluate(
        async ({ kb, dbName, dbVersion, stores, bundleStore }) => {
          await new Promise<void>((resolve, reject) => {
            // Mirror the app's schema (DB_VERSION and CRYPTO_STORES, imported
            // from packages/core/src/crypto/storage.ts) so the app attaches to
            // a consistent database and skips its own upgrade.
            const req = indexedDB.open(dbName, dbVersion);
            req.onupgradeneeded = () => {
              const db = req.result;
              for (const { name, keyPath } of stores) {
                if (!db.objectStoreNames.contains(name))
                  db.createObjectStore(name, { keyPath });
              }
            };
            req.onsuccess = () => {
              const db = req.result;
              // An existing database at this version but without the full
              // schema would make the app fail later and far from the cause.
              const missing = stores
                .map((store) => store.name)
                .filter((name) => !db.objectStoreNames.contains(name));
              if (missing.length > 0) {
                db.close();
                reject(
                  new Error(
                    `${dbName} v${db.version} is missing object store(s): ${missing.join(', ')}`,
                  ),
                );
                return;
              }
              const tx = db.transaction(bundleStore, 'readwrite');
              tx.objectStore(bundleStore).put({
                id: 'current',
                keyBundle: new Uint8Array(kb),
              });
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () =>
              reject(
                req.error ??
                  new Error(`Could not open ${dbName} at v${dbVersion}`),
              );
          });
        },
        {
          kb: crypto.kb as number[],
          dbName: DB_NAME,
          dbVersion: DB_VERSION,
          stores: CRYPTO_STORES.map(({ name, keyPath }) => ({ name, keyPath })),
          bundleStore: STORE_KEY_BUNDLE,
        },
      );
    }
  }

  return { context, page };
}

/**
 * Save a browser context's storage state to `.auth/{name}.json`.
 * Also persists the E2EE crypto state (master key from localStorage,
 * encrypted key bundle from IndexedDB) for cross-journey restoration.
 */
export async function saveAuth(
  context: BrowserContext,
  name: string,
): Promise<void> {
  fs.mkdirSync('.auth', { recursive: true });
  await context.storageState({ path: `.auth/${name}.json` });

  // Persist E2EE crypto state that storageState doesn't cover.
  const pages = context.pages();
  if (pages.length > 0) {
    const crypto = await pages[0]
      .evaluate(
        async ({ dbName, bundleStore }) => {
          const mk = localStorage.getItem('meza-mk');
          const sk = sessionStorage.getItem('meza-sk');
          if (!mk) return null;

          // Read key bundle from IndexedDB. Open WITHOUT a version so we attach
          // to whatever version the app created rather than forcing a
          // downgrade, which throws VersionError and silently loses the bundle
          // (leaving replayed users unauthenticated).
          const kb = await new Promise<number[] | null>((resolve) => {
            const req = indexedDB.open(dbName);
            req.onerror = () => resolve(null);
            req.onsuccess = () => {
              const db = req.result;
              if (!db.objectStoreNames.contains(bundleStore)) {
                db.close();
                resolve(null);
                return;
              }
              const tx = db.transaction(bundleStore, 'readonly');
              const get = tx.objectStore(bundleStore).get('current');
              tx.oncomplete = () => {
                const record = get.result as
                  | { keyBundle: Uint8Array }
                  | undefined;
                db.close();
                resolve(record ? Array.from(record.keyBundle) : null);
              };
              tx.onerror = () => resolve(null);
            };
          });

          return { mk, sk, kb };
        },
        { dbName: DB_NAME, bundleStore: STORE_KEY_BUNDLE },
      )
      .catch(() => null);

    if (crypto) {
      fs.writeFileSync(`.auth/${name}-crypto.json`, JSON.stringify(crypto));
    }
  }
}
