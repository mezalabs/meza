import { defineConfig, devices } from '@playwright/test';

const CI = !!process.env.CI;

const chrome = {
  ...devices['Desktop Chrome'],
  permissions: ['clipboard-read', 'clipboard-write'],
};

export default defineConfig({
  fullyParallel: false,
  forbidOnly: CI,
  retries: 0,
  // Journeys share one world (users, Test Server) and run in file order.
  workers: 1,
  reporter: CI ? 'blob' : [['html', { open: 'never' }]],
  timeout: 120_000,
  outputDir: './test-results',

  // One wait budget for every web-first assertion. Waits that are slow by
  // nature (key derivation, voice, key distribution) pass their own timeout.
  expect: { timeout: 15_000 },

  use: {
    // scripts/ports.sh sets BASE_URL to this worktree's stack (task test:e2e*).
    baseURL: process.env.BASE_URL ?? 'http://localhost:4080',
    // Kept only for a failed test. Registration and recovery put recovery
    // phrases on screen and in fill() arguments, and a trace records both.
    // The accounts live on a throwaway stack, but nothing that passes keeps
    // a copy. Needs @playwright/test >= 1.65.1 on Node 26: older trace merging
    // hangs after the test body (see docs/CLIENT.md § E2E tests).
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    // Fail fast on a missing/stale locator instead of hanging until the
    // per-test timeout.
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },

  // stack → actors → journeys. A failed dependency project skips everything
  // after it, so a broken stack or a failed registration stops the run at
  // its cause instead of failing later journeys on a sign-up screen.
  projects: [
    {
      name: 'setup',
      testDir: '.',
      testMatch: /global-setup\.ts/,
      teardown: 'teardown',
    },
    {
      name: 'teardown',
      testDir: '.',
      testMatch: /global-teardown\.ts/,
    },
    {
      // Registers alice, bob and charlie, builds Test Server, and saves each
      // user's session to .auth/ for the journeys (setup/actors.setup.ts).
      name: 'actors',
      testDir: './setup',
      testMatch: /\.setup\.ts$/,
      use: chrome,
      dependencies: ['setup'],
    },
    {
      name: 'chromium',
      testDir: './journeys',
      use: chrome,
      dependencies: ['actors'],
    },
  ],
});
