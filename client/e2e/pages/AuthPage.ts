import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { serverListFetch, settleStartup } from './Shell';

/** Registration derives keys with Argon2 before the phrase shows. */
const KEY_DERIVATION_TIMEOUT = 60_000;

/** The RPC that publishes a new account's public key. */
const REGISTER_PUBLIC_KEY = '/meza.v1.KeyService/RegisterPublicKey';

/** The signed-out auth form (LandingPage → AuthForm). */
export class AuthPage {
  readonly page: Page;
  readonly signUpTab: Locator;
  readonly signInTab: Locator;
  readonly form: Locator;
  readonly emailInput: Locator;
  readonly usernameInput: Locator;
  readonly passwordInput: Locator;
  readonly confirmPasswordInput: Locator;
  readonly createAccountButton: Locator;
  readonly signInButton: Locator;

  constructor(page: Page) {
    this.page = page;
    // The tabs sit above the form; the form's submit is also "Sign In".
    this.signUpTab = page.getByRole('button', { name: 'Sign Up', exact: true });
    this.signInTab = page
      .getByRole('button', { name: 'Sign In', exact: true })
      .first();
    this.form = page.locator('form');
    this.emailInput = page.getByPlaceholder('Email', { exact: true });
    this.usernameInput = page.getByPlaceholder('Username', { exact: true });
    this.passwordInput = page.getByPlaceholder('Password', { exact: true });
    this.confirmPasswordInput = page.getByPlaceholder('Confirm password');
    this.createAccountButton = page.getByRole('button', {
      name: 'Create Account',
      exact: true,
    });
    this.signInButton = this.form.getByRole('button', {
      name: 'Sign In',
      exact: true,
    });
  }

  /** Load the app signed out and wait for the auth form. */
  async goto() {
    await this.page.goto('/');
    await this.expectForm();
  }

  /** The auth form is showing (e.g. after a load or a log out). */
  async expectForm() {
    await expect(this.signUpTab).toBeVisible();
  }

  async switchToSignUp() {
    await this.signUpTab.click();
    await expect(this.createAccountButton).toBeVisible();
  }

  async switchToSignIn() {
    await this.signInTab.click();
    await expect(this.signInButton).toBeVisible();
  }

  /** Fill the registration form and click Create Account (does not handle recovery phrase). */
  async register(email: string, username: string, password: string) {
    await this.switchToSignUp();
    await this.emailInput.fill(email);
    await this.usernameInput.fill(username);
    await this.passwordInput.fill(password);
    await this.confirmPasswordInput.fill(password);
    await this.createAccountButton.click();
  }

  /**
   * Full registration: fill the form, confirm the recovery phrase, and wait
   * until the account is usable by others. Returns the 12-word phrase.
   *
   * The shell renders as soon as the session is set, before the client has
   * published its public key (finalizeRegistration in core/src/api/auth.ts
   * does that last, and swallows its errors). Closing the page in that
   * window drops the key, and later key lookups for the user fail. So this
   * waits for the publication itself.
   */
  async registerAndConfirm(
    email: string,
    username: string,
    password: string,
  ): Promise<string> {
    await this.register(email, username, password);
    const published = this.page.waitForResponse(
      (res) => new URL(res.url()).pathname === REGISTER_PUBLIC_KEY,
      { timeout: KEY_DERIVATION_TIMEOUT },
    );
    const serverList = serverListFetch(this.page);
    const phrase = await this.confirmRecoveryPhrase();
    const res = await published;
    expect(res.ok(), `${REGISTER_PUBLIC_KEY} answered ${res.status()}`).toBe(
      true,
    );
    await settleStartup(this.page, serverList);
    return phrase;
  }

  /** Read the 12 recovery words from the phrase display grid. */
  async getRecoveryPhraseWords(): Promise<string[]> {
    await expect(
      this.page.getByText('Recovery Phrase', { exact: true }),
    ).toBeVisible({ timeout: KEY_DERIVATION_TIMEOUT });
    const words = this.page.locator('.grid .font-mono');
    await expect(words).toHaveCount(12);
    return (await words.allTextContents()).map((w) => w.trim());
  }

  /**
   * Check the confirmation checkbox and click Continue on the recovery phrase screen.
   * Returns the phrase as a space-separated string.
   */
  async confirmRecoveryPhrase(): Promise<string> {
    const words = await this.getRecoveryPhraseWords();
    await this.page.getByLabel(/I have saved my recovery phrase/i).check();
    await this.page.getByRole('button', { name: /continue/i }).click();
    return words.join(' ');
  }

  async login(identifier: string, password: string) {
    await this.switchToSignIn();
    await this.page.getByPlaceholder('Email or username').fill(identifier);
    await this.passwordInput.fill(password);
    await this.signInButton.click();
  }

  /** Sign in and wait until the shell's startup has settled. */
  async loginAndWait(identifier: string, password: string) {
    const serverList = serverListFetch(this.page);
    await this.login(identifier, password);
    await settleStartup(this.page, serverList);
  }

  /** Navigate to the account recovery form from the login view. */
  async switchToRecover() {
    await this.switchToSignIn();
    await this.page
      .getByRole('button', { name: /recover with recovery phrase/i })
      .click();
    await expect(
      this.page.getByRole('heading', { name: 'Recover Account' }),
    ).toBeVisible();
  }

  /**
   * Fill and submit the account recovery form, then confirm the new recovery
   * phrase, which recovery always shows. Returns the new phrase.
   */
  async recoverAccount(
    email: string,
    phrase: string,
    newPassword: string,
  ): Promise<string> {
    await this.page.getByPlaceholder('Email').fill(email);
    await this.page
      .getByPlaceholder('Enter your 12-word recovery phrase')
      .fill(phrase);
    await this.page
      .getByPlaceholder('New password', { exact: true })
      .fill(newPassword);
    await this.page.getByPlaceholder('Confirm new password').fill(newPassword);
    const serverList = serverListFetch(this.page);
    await this.page.getByRole('button', { name: /recover account/i }).click();
    const newPhrase = await this.confirmRecoveryPhrase();
    // Recovery signs in: wait out the shell's startup navigation, or it
    // replaces whatever the test opens next (such as Settings).
    await settleStartup(this.page, serverList);
    return newPhrase;
  }

  async expectError(text: string) {
    await expect(this.page.getByText(text)).toBeVisible();
  }
}
