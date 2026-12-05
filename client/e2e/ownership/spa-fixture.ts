import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import type { BrowserContext, Page, Route } from '@playwright/test';

const dist = resolve(import.meta.dirname, '../../packages/web/dist');
const mime: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};
export async function register(page: Page, id: string) {
  await page.getByPlaceholder('Email').fill(`${id}@example.invalid`);
  await page.getByPlaceholder('Username').fill(id);
  await page
    .getByPlaceholder('Password', { exact: true })
    .fill('synthetic fixture');
  await page.getByPlaceholder('Confirm password').fill('synthetic fixture');
  await page.getByRole('button', { name: 'Create Account' }).click();
  await page.getByLabel(/I have saved my recovery phrase/i).check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).waitFor();
}

export async function serveSpa(
  context: BrowserContext,
  origin: string,
  rpc: (route: Route, path: string) => Promise<void>,
) {
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (!path.startsWith('/meza.v1.')) {
      if (path !== '/' && !/^\/(?:assets|icons)\/[\w.-]+$/.test(path))
        return route.fulfill({ status: 404 });
      const file = path === '/' ? '/index.html' : path;
      return route.fulfill({
        body: await readFile(`${dist}${file}`),
        contentType: mime[extname(file)] ?? 'application/octet-stream',
      });
    }
    return rpc(route, path);
  });
}
export const settings = (p: Page) =>
  p.getByRole('button', { name: 'Settings', exact: true });
export const ignoreStorageEvents = (page: Page) =>
  page.addInitScript(() =>
    window.addEventListener(
      'storage',
      (e) => e.stopImmediatePropagation(),
      true,
    ),
  );
// GatewayEnvelope: enum field 1 IDENTIFY (4), length-delimited JSON field 2.
// Keep only pass/fail observations, not frames, headers or snapshots.
export function matchesIdentify(frame: string | Buffer, token: string) {
  const json = Buffer.from(JSON.stringify({ token }));
  return (
    Buffer.isBuffer(frame) &&
    frame.equals(Buffer.concat([Buffer.from([8, 4, 18, json.length]), json]))
  );
}
