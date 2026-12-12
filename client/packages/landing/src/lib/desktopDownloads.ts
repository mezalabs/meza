// Download links for the newest published desktop release.
//
// The site is a static build, deployed by Cloudflare Pages on every push to
// main. A release bump merges to main before desktop-release.yml has built the
// release and before anyone publishes it, so the version found at build time is
// the previous one. The build bakes that in as a fallback, and the page asks
// GitHub again when a visitor goes to download (see Hero.astro).

export const GITHUB_REPO = 'mezalabs/meza';
export const RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
const RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=30`;

export const PLATFORMS = [
  { os: 'macos', label: 'macOS', suffix: 'mac-arm64.dmg' },
  { os: 'windows', label: 'Windows', suffix: 'win-x64.exe' },
  { os: 'linux', label: 'Linux', suffix: 'linux-x86_64.AppImage' },
] as const;

export type DesktopOs = (typeof PLATFORMS)[number]['os'];
export type DesktopDownloads = {
  version: string;
  links: Record<DesktopOs, string>;
};

const TAG = /^desktop-v(\d+\.\d+\.\d+)$/;

interface Release {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

function assetNames(release: Release): Set<string> {
  if (!Array.isArray(release.assets)) return new Set();
  return new Set(
    release.assets
      .map((a: { name?: unknown }) => a?.name)
      .filter((n): n is string => typeof n === 'string'),
  );
}

/**
 * Picks the newest published desktop release that carries an installer for
 * every platform we offer, so all of the page's buttons name the same version.
 * GitHub lists releases newest first.
 */
export function pickDesktopDownloads(
  releases: unknown,
): DesktopDownloads | null {
  if (!Array.isArray(releases)) return null;
  for (const release of releases as Release[]) {
    if (release?.draft !== false || release.prerelease !== false) continue;
    if (typeof release.tag_name !== 'string') continue;
    const version = TAG.exec(release.tag_name)?.[1];
    if (!version) continue;
    const names = assetNames(release);
    const files = PLATFORMS.map((p) => `Meza-${version}-${p.suffix}`);
    if (!files.every((f) => names.has(f))) continue;
    const links = Object.fromEntries(
      PLATFORMS.map((p, i) => [
        p.os,
        `${RELEASES_URL}/download/desktop-v${version}/${files[i]}`,
      ]),
    ) as Record<DesktopOs, string>;
    return { version, links };
  }
  return null;
}

export async function fetchDesktopDownloads(
  signal?: AbortSignal,
): Promise<DesktopDownloads | null> {
  try {
    const res = await fetch(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json' },
      signal,
    });
    if (!res.ok) return null;
    return pickDesktopDownloads(await res.json());
  } catch {
    return null;
  }
}
