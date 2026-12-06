/**
 * Shared Playwright fixtures for the journeys. Import `test` and `expect` from
 * here instead of `@playwright/test`.
 *
 * e2eeConsole (automatic): fails the test when any page logs an `[E2EE]`
 * console error that the test did not declare as expected. Journeys open
 * their own contexts with `browser.newContext()` (see createContext), so the
 * fixture watches every context the browser creates during the test, not
 * only the default `page`.
 *
 *   test('…', async ({ browser, e2eeConsole }) => {
 *     e2eeConsole.allow(/channel key prefetch failed/); // only if by design
 *   });
 */

import {
  type Browser,
  type BrowserContext,
  test as base,
  expect,
} from '@playwright/test';

export { expect };

const E2EE_MARKER = '[E2EE]';

/** Names contexts in error reports (createContext labels them per user). */
const contextLabels = new WeakMap<BrowserContext, string>();

export function labelContext(context: BrowserContext, label: string): void {
  contextLabels.set(context, label);
}

export type E2EEConsole = {
  /** Treat matching `[E2EE]` errors as expected; they no longer fail the test. */
  allow(pattern: RegExp): void;
  /** Every `[E2EE]` error seen so far, expected or not, prefixed by context. */
  errors(): readonly string[];
};

export const test = base.extend<{ e2eeConsole: E2EEConsole }>({
  e2eeConsole: [
    async ({ browser }, use, testInfo) => {
      const seen: string[] = [];
      const allowed: RegExp[] = [];
      const watched = new WeakSet<BrowserContext>();
      let unnamed = 0;

      const watch = (context: BrowserContext) => {
        if (watched.has(context)) return;
        watched.add(context);
        const fallback = `context ${++unnamed}`;
        context.on('console', (msg) => {
          if (msg.type() !== 'error') return;
          const text = msg.text();
          if (!text.includes(E2EE_MARKER)) return;
          seen.push(`[${contextLabels.get(context) ?? fallback}] ${text}`);
        });
      };

      for (const context of browser.contexts()) watch(context);
      // Browser.newPage() goes through newContext() as well.
      const patched = browser as Browser & {
        newContext: Browser['newContext'];
      };
      const original = browser.newContext;
      patched.newContext = async (...args) => {
        const context = await original.apply(browser, args);
        watch(context);
        return context;
      };

      try {
        await use({
          allow: (pattern) => {
            allowed.push(pattern);
          },
          errors: () => [...seen],
        });
      } finally {
        // Drop the own property so the prototype method shows through again.
        delete (patched as Partial<typeof patched>).newContext;
      }

      if (seen.length > 0) {
        await testInfo.attach('E2EE console errors', {
          contentType: 'text/plain',
          body: seen.join('\n'),
        });
      }
      const unexpected = seen.filter(
        (line) => !allowed.some((pattern) => pattern.test(line)),
      );
      expect(
        unexpected,
        `Unexpected ${E2EE_MARKER} console errors (declare expected ones with e2eeConsole.allow)`,
      ).toEqual([]);
    },
    { auto: true },
  ],
});
