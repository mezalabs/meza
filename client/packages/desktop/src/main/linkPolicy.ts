// Decides what happens to a URL the renderer tries to open or navigate to.
// Pure (no Electron imports) so it can be unit-tested; linkGuard.ts wires it
// into every webContents.
//
// Third-party pages must never load in an app window: the main window carries
// the preload/electronAPI bridge. So links leave for the system browser, and
// only the app's own origin may load in place.

/**
 * - `in-app`: let the navigation proceed (in-place navigation only).
 * - `external`: open with the system handler (browser or mail client).
 * - `download`: an attachment URL; save it from the app. Media URLs carry the
 *   session token as a query parameter, so they must not go to the browser,
 *   where the token would land in history and sync.
 * - `deny`: drop it.
 */
export type LinkAction = 'in-app' | 'external' | 'download' | 'deny';

export interface LinkPolicy {
  /** Origins the app itself is served from (meza://app, dev server, serverUrl). */
  appOrigins: readonly string[];
  /** Origins that serve /media/ attachments (API server, and the app origin in dev). */
  mediaOrigins: readonly string[];
}

/** `new-window`: window.open / target=_blank. `navigate`: in-place navigation or redirect. */
export type LinkContext = 'new-window' | 'navigate';

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const WEB_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Normalized `scheme://host[:port]` for a URL, or null when it has no host.
 * WHATWG `URL.origin` is "null" for non-special schemes such as meza:, so it
 * can't be used to compare app origins; build it from protocol and host
 * instead. Non-special hosts keep their case in the parser, so lowercase here.
 */
export function originOf(input: string | URL): string | null {
  let url: URL;
  try {
    url = typeof input === 'string' ? new URL(input) : input;
  } catch {
    return null;
  }
  if (!url.host) return null;
  return `${url.protocol}//${url.host}`.toLowerCase();
}

/** Builds a policy from raw origin/URL strings, dropping any that don't parse. */
export function createLinkPolicy(options: {
  appUrls: readonly (string | undefined)[];
  mediaUrls: readonly (string | undefined)[];
}): LinkPolicy {
  const normalize = (urls: readonly (string | undefined)[]) => [
    ...new Set(
      urls
        .filter((u): u is string => !!u)
        .map((u) => originOf(u))
        .filter((o): o is string => o !== null),
    ),
  ];
  return {
    appOrigins: normalize(options.appUrls),
    mediaOrigins: normalize(options.mediaUrls),
  };
}

export function classifyLink(
  raw: string,
  policy: LinkPolicy,
  context: LinkContext,
): LinkAction {
  let url: URL;
  try {
    // No base: relative and protocol-relative ("//evil.com") URLs are
    // rejected. Electron always hands us absolute URLs.
    url = new URL(raw);
  } catch {
    return 'deny';
  }

  const origin = originOf(url);
  const isWeb = WEB_PROTOCOLS.has(url.protocol);

  if (
    isWeb &&
    origin !== null &&
    policy.mediaOrigins.includes(origin) &&
    url.pathname.startsWith('/media/')
  ) {
    return 'download';
  }

  if (origin !== null && policy.appOrigins.includes(origin)) {
    if (context === 'navigate') return 'in-app';
    // A new window on the app's own origin: never another app window. A web
    // origin (dev server, serverUrl) is a real page, so the browser can show
    // it; meza://app is not, and handing it to the OS would route it back
    // here as a deep link.
    return isWeb ? 'external' : 'deny';
  }

  return EXTERNAL_PROTOCOLS.has(url.protocol) ? 'external' : 'deny';
}
