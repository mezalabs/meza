// Update decisions, kept free of `electron` imports so Vitest (node) can load them.

// Shared with preload/renderer via IPC.
// Canonical definition: client/packages/core/src/types/electron.d.ts

export type UpdateUrgency = 'patch' | 'minor' | 'major';

export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | {
      state: 'available';
      version: string;
      urgency: UpdateUrgency;
      releaseUrl: string;
      /**
       * The app can't install it (Linux other than the AppImage): link to the
       * release page. Absent from desktop versions that only knew Linux.
       */
      manual?: boolean;
    }
  | {
      state: 'downloading';
      version: string;
      urgency: UpdateUrgency;
      percent: number;
    }
  | {
      state: 'ready';
      version: string;
      urgency: UpdateUrgency;
    }
  | {
      state: 'error';
      message: string;
      /** Set when looking for an update failed, not downloading or installing. */
      during?: 'check';
    };

/**
 * How a check ended. `available` covers an update that is already downloading
 * or waiting to be installed. Unlike the status, this reports network errors.
 */
export type UpdateCheckResult = 'current' | 'available' | 'failed';

/**
 * Where the updater is, and the one version that is about. electron-updater
 * keeps a single pending file and deletes it when a replacement starts to
 * download, so there is never a second version to fall back to.
 *
 * `available` is Linux only: the user is told, nothing is downloaded.
 */
export type UpdateFlow =
  | { phase: 'none' }
  | {
      phase: 'available' | 'downloading' | 'ready' | 'installing';
      version: string;
    };

function parts(version: string): number[] {
  return version.split('.').map((n) => Number.parseInt(n, 10) || 0);
}

/** Whether `a` is a later x.y.z version than `b`. */
export function isNewer(a: string, b: string): boolean {
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

export function getUrgency(current: string, next: string): UpdateUrgency {
  const [cMaj = 0, cMin = 0] = parts(current);
  const [nMaj = 0, nMin = 0] = parts(next);
  if (nMaj > cMaj) return 'major';
  if (nMaj === cMaj && nMin > cMin) return 'minor';
  return 'patch';
}

/**
 * Whether to ask the feed now. A `ready` update is still checked for, so a
 * newer release replaces it. A download is not: electron-updater can't switch
 * it to another version, so the check would only mislabel it.
 */
export function canCheck(flow: UpdateFlow): boolean {
  return flow.phase !== 'downloading' && flow.phase !== 'installing';
}

/**
 * The feed offers `version`. Returns the same flow when there is nothing new
 * to do; a new `downloading` flow means "start the download".
 */
export function onOffered(
  flow: UpdateFlow,
  version: string,
  canDownload: boolean,
): UpdateFlow {
  if (!canCheck(flow)) return flow;
  if (flow.phase === 'ready' && !isNewer(version, flow.version)) return flow;
  return { phase: canDownload ? 'downloading' : 'available', version };
}

/** The feed has nothing newer than the running version. */
export function onNotOffered(flow: UpdateFlow): UpdateFlow {
  return flow.phase === 'available' ? { phase: 'none' } : flow;
}

/**
 * Something failed. A failed check leaves the flow alone; a failed download or
 * install starts over, so the next check offers the update again.
 */
export function onFailed(flow: UpdateFlow): UpdateFlow {
  return canCheck(flow) ? flow : { phase: 'none' };
}

const RELEASES_URL = 'https://github.com/mezalabs/meza/releases';

/** The GitHub release page for a desktop version, or the release list. */
export function releaseUrl(version?: string): string {
  return version && /^\d+\.\d+\.\d+$/.test(version)
    ? `${RELEASES_URL}/tag/desktop-v${version}`
    : RELEASES_URL;
}
