import { defineConfig } from '@playwright/test';

// Isolated repository proof: no live journey setup, auth snapshots or traces.
export default defineConfig({
  testDir: '.',
  testMatch: [
    'ownership.spec.ts',
    'spa.spec.ts',
    'gateway.spec.ts',
    'persistence.spec.ts',
    'closure.spec.ts',
  ],
  reporter: 'list',
  workers: 1,
  retries: 0,
  outputDir: '../test-results/private/ownership-proof',
  preserveOutput: 'never',
  use: {
    serviceWorkers: 'block',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
