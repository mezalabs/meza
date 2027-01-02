import { lookup } from 'node:dns/promises';
import { type BrowserWindow, clipboard, ipcMain, net } from 'electron';
import {
  GIF_FETCH_TIMEOUT_MS,
  GIF_MAX_REDIRECTS,
  gifUrlFromClipboardHtml,
  isFetchableUrl,
  isGifBytes,
  isPublicAddress,
} from './clipboardGifPolicy.js';

/** What the renderer gets: the GIF and the URL it came from. */
export interface OriginalGif {
  url: string;
  bytes: Uint8Array;
}

/** The chat's attachment limit (MAX_ATTACHMENT_BYTES in the UI). */
const MAX_BYTES = 50 * 1024 * 1024;

/**
 * An in-memory session of its own: nothing the app or the user's other
 * requests hold (cookies, cache, auth) goes with the fetch, and nothing it
 * gets back stays.
 */
const PARTITION = 'clipboard-gif';

type Hop = { bytes: Buffer } | { redirect: string } | null;

/** One GET, not following a redirect: its body, where it points, or null. */
function getOnce(url: URL, timeoutMs: number): Promise<Hop> {
  return new Promise((resolve) => {
    const request = net.request({
      url: url.href,
      partition: PARTITION,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'manual',
      headers: { Accept: 'image/gif' },
    });
    let settled = false;
    const done = (hop: Hop) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!hop || 'redirect' in hop) request.abort();
      resolve(hop);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    // Not followed here: the next host is checked first, which takes a DNS
    // lookup, and followRedirect() must be called at once.
    request.on('redirect', (_status, _method, to) => done({ redirect: to }));
    request.on('response', (response) => {
      const length = Number(response.headers['content-length'] ?? 0);
      if (response.statusCode !== 200 || length > MAX_BYTES) {
        done(null);
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk) => {
        // Not a GIF (an error page, a WebP the CDN chose): stop at once.
        if (size === 0 && chunk.length >= 6 && !isGifBytes(chunk)) {
          done(null);
          return;
        }
        size += chunk.length;
        if (size > MAX_BYTES) {
          chunks.length = 0;
          done(null);
        } else chunks.push(chunk);
      });
      // A Buffer is a Uint8Array, and crosses IPC as one.
      response.on('end', () => done({ bytes: Buffer.concat(chunks, size) }));
      response.on('error', () => done(null));
    });
    request.on('error', () => done(null));
    request.end();
  });
}

/**
 * Whether every address the host resolves to is a public one, so a paste
 * can't reach the local network by a name that points there. (A name that
 * answers differently for the request itself, DNS rebinding, gets past
 * this; it gets a blind GET and nothing back but a GIF.)
 */
async function resolvesPublic(url: URL, deadline: number): Promise<boolean> {
  // A lookup can't be cancelled, and a dead resolver takes the OS's own
  // timeout to fail, so it is raced against the fetch's deadline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<[]>((resolve) => {
    timer = setTimeout(() => resolve([]), deadline - Date.now());
  });
  try {
    const found = await Promise.race([
      lookup(url.hostname, { all: true, verbatim: true }),
      timedOut,
    ]);
    return found.length > 0 && found.every((a) => isPublicAddress(a.address));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET a URL's body, following up to GIF_MAX_REDIRECTS redirects, each to
 * another fetchable public https URL, all within GIF_FETCH_TIMEOUT_MS; null
 * on any failure.
 */
async function fetchBytes(first: URL): Promise<Buffer | null> {
  const deadline = Date.now() + GIF_FETCH_TIMEOUT_MS;
  let url: URL | null = first;
  for (let hop = 0; hop <= GIF_MAX_REDIRECTS; hop++) {
    if (!url || !isFetchableUrl(url) || !(await resolvesPublic(url, deadline)))
      return null;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    const got = await getOnce(url, left);
    if (!got) return null;
    if ('bytes' in got) return got.bytes;
    url = URL.parse(got.redirect, url.href);
  }
  return null;
}

/** The clipboard's HTML, or '' when it has none. */
async function clipboardHtml(): Promise<string> {
  for (const item of await clipboard.read())
    if (item.types.includes('text/html'))
      return (await item.getType('text/html')).text();
  return '';
}

/**
 * The renderer asks, on a paste of an image copied in Chromium, for the GIF
 * the copy came from. The URL is read here from the clipboard, not taken
 * from the renderer, so only what the user copied is ever fetched.
 */
export function registerClipboardGif(win: BrowserWindow): void {
  ipcMain.handle(
    'clipboard:original-gif',
    async (event): Promise<OriginalGif | null> => {
      if (win.isDestroyed() || event.senderFrame !== win.webContents.mainFrame)
        return null;
      const url = gifUrlFromClipboardHtml(await clipboardHtml());
      if (!url) return null;
      const bytes = await fetchBytes(url);
      // Only ever a GIF (checked on its first bytes): nothing else a URL
      // serves reaches the renderer.
      return bytes && isGifBytes(bytes) ? { url: url.href, bytes } : null;
    },
  );
}
