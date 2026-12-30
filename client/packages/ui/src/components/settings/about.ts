import type { UpdateStatus } from '@meza/core';
import type { UserCheck } from '../../stores/updates.ts';
import { RELEASES_URL } from '../../utils/projectLinks.ts';

const SEMVER = /^\d+\.\d+\.\d+$/;

/** "v0.4.17". A web version is a git hash and a build date, so it gets no "v". */
export function versionLabel(version: string): string {
  return SEMVER.test(version) ? `v${version}` : version;
}

/**
 * The release notes link. Only desktop versions lead to their own release: web
 * builds have none, and mobile versions are numbered separately.
 */
export function releaseNotes(
  version: string,
  isDesktop: boolean,
): { label: string; href: string } {
  return isDesktop && SEMVER.test(version)
    ? {
        label: versionLabel(version),
        href: `${RELEASES_URL}/tag/desktop-v${version}`,
      }
    : { label: 'GitHub releases', href: RELEASES_URL };
}

/** What the About page says next to the version. */
export type UpdateView =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'current' }
  /** No update found, by a desktop app that can't say if the check worked. */
  | { kind: 'none-found' }
  /** `percent` is null until the download reports progress. */
  | { kind: 'downloading'; version: string; percent: number | null }
  | { kind: 'ready'; version: string }
  /** The app can't install it (a Linux .deb), so link to it. */
  | { kind: 'available'; version: string; releaseUrl: string }
  /**
   * `manual`: offer a download by hand. Trying again may not help when the
   * release feed is at fault; a network error passes.
   */
  | { kind: 'failed'; during: 'check' | 'update'; manual: boolean };

export function updateView(
  status: UpdateStatus,
  userCheck: UserCheck,
  /** The app only links to updates (see UpdateState.installsInApp). */
  manual: boolean,
): UpdateView {
  // An update on offer says more than how the last check went.
  switch (status.state) {
    case 'ready':
      return { kind: 'ready', version: status.version };
    case 'downloading':
      return {
        kind: 'downloading',
        version: status.version,
        percent: Math.min(Math.round(status.percent), 100),
      };
    case 'available':
      return manual
        ? {
            kind: 'available',
            version: status.version,
            releaseUrl: status.releaseUrl,
          }
        : { kind: 'downloading', version: status.version, percent: null };
  }
  if (userCheck === 'pending' || status.state === 'checking') {
    return { kind: 'checking' };
  }
  const isError = status.state === 'error';
  if (userCheck === 'failed' || (isError && status.during === 'check')) {
    return { kind: 'failed', during: 'check', manual: isError };
  }
  if (isError) return { kind: 'failed', during: 'update', manual: true };
  switch (userCheck) {
    case 'current':
      return { kind: 'current' };
    case 'unknown':
      return { kind: 'none-found' };
    case 'available':
      // The update was found but is gone again: its download lost the network,
      // which the updater reports as idle. A manual update never downloads.
      return manual
        ? { kind: 'idle' }
        : { kind: 'failed', during: 'update', manual: true };
    case 'none':
      return { kind: 'idle' };
  }
}
