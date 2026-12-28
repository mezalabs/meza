import { defineConfig, devices } from '@playwright/test';

const CI = !!process.env.CI;

// UI components in a real browser, with no backend stack.
export default defineConfig({
  forbidOnly: CI,
  reporter: 'list',
  outputDir: '../test-results/browser',
  use: {
    ...devices['Desktop Chrome'],
    // GitHub's runners come with Chrome, so CI downloads no browser.
    channel: CI ? 'chrome' : undefined,
    baseURL: `http://127.0.0.1:${process.env.FIXTURE_PORT}`,
    actionTimeout: 5_000,
  },
  webServer: {
    // Built rather than served by Vite's dev server, which reloads the page
    // when it finds a dependency it hasn't bundled yet.
    command:
      'pnpm exec vite build e2e/browser/fixture --logLevel error --minify false && pnpm exec vite preview e2e/browser/fixture --host 127.0.0.1 --port 0',
    cwd: '../..',
    // Any free port, so worktrees can run at once. Playwright sets
    // FIXTURE_PORT from what the server prints; colour codes would split it.
    env: { NO_COLOR: '1', FORCE_COLOR: '0' },
    wait: { stdout: /127\.0\.0\.1:(?<fixture_port>\d+)/ },
  },
});
