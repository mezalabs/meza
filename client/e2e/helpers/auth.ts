import type { Page } from '@playwright/test';
import { AuthPage } from '../pages/AuthPage';

/**
 * The users the actors setup project (setup/actors.setup.ts) registers and
 * saves to `.auth/<name>.json`. nuke.ts removes every `e2e_` user.
 */
export const TEST_USERS = {
  alice: {
    email: 'e2e_alice@test.local',
    username: 'e2e_alice',
    password: 'testpass123',
  },
  bob: {
    email: 'e2e_bob@test.local',
    username: 'e2e_bob',
    password: 'testpass123',
  },
  charlie: {
    email: 'e2e_charlie@test.local',
    username: 'e2e_charlie',
    password: 'testpass123',
  },
} as const;

export type TestUserName = keyof typeof TEST_USERS;

/** Alice's server, built by the actors setup project; bob is a member. */
export const TEST_SERVER = 'Test Server';

/** A throwaway user with a per-run name, for a journey to register itself. */
export function oneOffUser(label: string) {
  const suffix = Date.now().toString(36);
  return {
    email: `e2e_${label}_${suffix}@test.local`,
    username: `e2e_${label.slice(0, 1)}${suffix}`,
    password: 'testpass123',
  };
}

/** Sign in through the auth form, on a fresh device, and wait for the shell. */
export async function loginViaUI(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  const auth = new AuthPage(page);
  await auth.goto();
  await auth.loginAndWait(email, password);
}
