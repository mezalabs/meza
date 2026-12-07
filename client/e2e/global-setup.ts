import { expect, test as setup } from '@playwright/test';

// Host ports of the stack under test. scripts/ports.sh exports them (the
// Taskfile and scripts/e2e-stack.sh run it); the fallbacks are the main
// checkout's dev ports.
const SERVICES = [
  ['gateway', 'MEZA_GATEWAY_PORT', 8080],
  ['auth', 'MEZA_AUTH_PORT', 8081],
  ['chat', 'MEZA_CHAT_PORT', 8082],
  ['presence', 'MEZA_PRESENCE_PORT', 8083],
  ['media', 'MEZA_MEDIA_PORT', 8084],
  ['voice', 'MEZA_VOICE_PORT', 8085],
] as const;

setup('stack under test is this worktree', async ({ request, baseURL }) => {
  // Without this, a run whose own stack is down can pass against whatever
  // else listens on the port, such as another worktree's Vite.
  const expected = process.env.MEZA_STACK_ID;
  setup.skip(!expected, 'MEZA_STACK_ID not set (not started through task)');
  const res = await request
    .get(new URL('/__meza/stack.json', baseURL).toString())
    .catch(() => null);
  const body = res?.ok() ? await res.json().catch(() => null) : null;
  expect(
    body?.stack,
    `${baseURL} does not identify as ${expected}; is this worktree's stack running?`,
  ).toBe(expected);
});

setup('health check services', async ({ request }) => {
  for (const [name, envVar, fallback] of SERVICES) {
    const port = Number(process.env[envVar] ?? fallback);
    await expect
      .poll(
        async () =>
          (await request
            .get(`http://localhost:${port}/health`)
            .then((res) => res.status())
            .catch(() => 0)) || 'unreachable',
        {
          message: `${name} on port ${port} not healthy`,
          intervals: [500, 1_000, 2_000],
          timeout: 60_000,
        },
      )
      .toBe(200);
  }
});
