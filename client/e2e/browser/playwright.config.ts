import { defineConfig, devices } from '@playwright/test';

const PORT = 19244;
const CI = !!process.env.CI;

// UI components in a real browser, with no backend stack. CI runs these; the
// journeys need a stack and don't run there.
export default defineConfig({
  forbidOnly: CI,
  retries: 0,
  reporter: 'list',
  outputDir: '../test-results/browser',
  timeout: 30_000,
  use: {
    ...devices['Desktop Chrome'],
    // GitHub's runners come with Chrome, so CI downloads no browser.
    channel: CI ? 'chrome' : undefined,
    baseURL: `http://127.0.0.1:${PORT}`,
    actionTimeout: 5_000,
  },
  webServer: {
    // Built rather than served by Vite's dev server, which reloads the page
    // when it finds a dependency it hasn't bundled yet.
    command: `pnpm exec vite build e2e/browser/fixture --logLevel error && pnpm exec vite preview e2e/browser/fixture --host 127.0.0.1 --port ${PORT} --strictPort`,
    cwd: '../..',
    url: `http://127.0.0.1:${PORT}`,
  },
});
