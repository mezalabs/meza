// Which GIF a paste may fetch, and what may come back. Pure (no Electron
// imports) so it can be unit-tested; clipboardGif.ts does the fetching.
//
// Chromium puts a still PNG on the clipboard for an image copied from a web
// page, so a copied GIF loses its animation. Beside the PNG it puts the
// <img> as HTML, and on an explicit paste the app fetches that <img>'s
// original once, over https, with no cookies or referrer. The request goes
// to the site the user copied from, so these rules keep it to what that
// copy names and keep it off the local network.

/** Longest a fetch may take before the paste keeps the still image. */
export const GIF_FETCH_TIMEOUT_MS = 5_000;
/** Redirects followed, each to another https URL. */
export const GIF_MAX_REDIRECTS = 3;

/** What a browser escapes in an attribute value. */
const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&lt;': '<',
  '&gt;': '>',
};

const decodeEntities = (s: string) =>
  s.replace(/&(amp|quot|#39|lt|gt);/g, (m) => ENTITIES[m]);

/**
 * Whether the app may request this URL for a paste: https, a host name
 * (not an IP address, localhost or a .local name), and no user or password.
 * Where the name resolves is checked at fetch time (isPublicAddress).
 */
export function isFetchableUrl(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  // "localhost." is localhost: drop a trailing dot before looking.
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.')) return false; // localhost, intranet short names
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return false; // IPs
  return !/\.(localhost|local|internal|home\.arpa|lan)$/.test(host);
}

function ipv4Public(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 || // multicast, reserved, broadcast
    (a === 100 && b >= 64 && b < 128) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) // benchmarking
  );
}

/** Whether a resolved IPv4 or IPv6 address is on the public internet. */
export function isPublicAddress(ip: string): boolean {
  if (/^[\d.]+$/.test(ip)) return ipv4Public(ip);
  const v6 = ip.toLowerCase();
  const mapped = /^::ffff:([\d.]+)$/.exec(v6);
  if (mapped) return ipv4Public(mapped[1]);
  return !(
    v6 === '::' ||
    v6 === '::1' ||
    /^f[cd]/.test(v6) || // unique local
    /^fe[89ab]/.test(v6) || // link-local
    v6.startsWith('ff') // multicast
  );
}

/**
 * The GIF behind an image copied in Chromium: the src of the one <img> in
 * the clipboard's HTML, when it is an https URL ending in .gif. Null for
 * anything else, including HTML with more than one image.
 */
export function gifUrlFromClipboardHtml(html: string): URL | null {
  const imgs = html.match(/<img\b[^>]*>/gi);
  if (imgs?.length !== 1) return null;
  const m = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(imgs[0]);
  const raw = m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
  let url: URL;
  try {
    url = new URL(decodeEntities(raw.trim()));
  } catch {
    return null;
  }
  if (!isFetchableUrl(url) || !/\.gif$/i.test(url.pathname)) return null;
  return url;
}

/** Whether bytes are a GIF, whatever the server called them. */
export function isGifBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 6) return false;
  const sig = String.fromCharCode(...bytes.subarray(0, 6));
  return sig === 'GIF87a' || sig === 'GIF89a';
}
