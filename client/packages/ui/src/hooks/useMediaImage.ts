import { useMediaCredential, useRetrySignal } from '@meza/core';
import { useState } from 'react';

/**
 * For an <img> of our own media, whose URL the component builds in render
 * with the session's media credential. Renders the component again when that
 * credential changes, so the URL is never one whose token has run out.
 *
 * An <img> that failed never retries on its own, and one cut off while the
 * app was in the background would stay broken. So once `src` fails this
 * returns null (show the fallback: an initial) until the URL changes or the
 * app is back in front, online or reconnected, when a new element tries
 * again. Once a retry loads, that element stays.
 *
 * Give the <img> all four:
 * `<img key={i.key} src={i.src} onError={i.onError} onLoad={i.onLoad} />`.
 */
export function useMediaImage(src: string | undefined): {
  key: string;
  src: string;
  onError: () => void;
  onLoad: () => void;
} | null {
  useMediaCredential();
  const [failed, setFailed] = useState<{
    src: string;
    tries: number;
    /** The try whose element loaded: it keeps its key from then on. */
    loadedAt?: number;
  }>();
  const retrying = !!src && failed?.src === src;
  const loadedAt = retrying ? failed?.loadedAt : undefined;
  // Only an image still failing listens for the signal to try again.
  const signal = useRetrySignal((s) =>
    retrying && loadedAt === undefined ? s.tries : 0,
  );
  const tries = loadedAt ?? signal;
  if (!src || (retrying && loadedAt === undefined && failed?.tries === tries)) {
    return null;
  }
  return {
    // A new element for each try: the one that failed keeps its broken icon
    // even when given the same URL again.
    key: retrying ? `retry-${tries}` : 'first',
    src,
    onError: () => setFailed({ src, tries: useRetrySignal.getState().tries }),
    onLoad: () => {
      if (retrying && loadedAt === undefined) {
        setFailed((f) => f && { ...f, loadedAt: tries });
      }
    },
  };
}
