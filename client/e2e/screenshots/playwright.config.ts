import { defineConfig } from '@playwright/test';

// Store screenshots (task screenshots). Runs on the throwaway stack from
// scripts/e2e-stack.sh, seeded with the `showcase` preset; never part of the
// journeys. Writes to ./output, not test-results, which Playwright empties.
export default defineConfig({
  testDir: '.',
  testMatch: /\.shots\.ts$/,
  reporter: 'list',
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: '../test-results/screenshots',
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:4080',
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
});
