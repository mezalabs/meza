import { useMediaCredential, useRetrySignal } from '@meza/core';
import { useRef, useState } from 'react';

/**
 * For an <img> of our own media, whose URL the component builds in render
 * with the session's media credential. Renders the component again when that
 * credential changes, so a picture still to load never asks with a token that
 * has run out. One that has loaded keeps its URL and element: asking again
 * could only lose it.
 *
 * An <img> that failed never retries on its own, and one cut off while the
 * app was in the background would stay broken. So once `src` fails this
 * returns null (show the fallback: an initial) until the URL changes or the
 * app is back in front, online or reconnected, when a new element tries
 * again.
 *
 * Give the <img> these four:
 * `<img key={i.key} src={i.src} onError={i.onError} onLoad={i.onLoad} />`.
 */
export function useMediaImage(src: string | undefined): {
  key: string;
  src: string;
  onError: () => void;
  onLoad: () => void;
  loaded: boolean;
} | null {
  useMediaCredential();
  // Which picture it is: the credential is in the query.
  const id = src?.split('?')[0];
  const [loaded, setLoaded] = useState<{
    id: string;
    src: string;
    key: string;
  }>();
  const [failed, setFailed] = useState<{ src: string; tries: number }>();
  const began = useRef<{ element: string; tries: number }>(undefined);
  const kept = loaded?.id === id ? loaded : undefined;
  const retrying = !kept && !!src && failed?.src === src;
  // Only an image still failing listens for the signal to try again.
  const tries = useRetrySignal((s) => (retrying ? s.tries : 0));
  if (!src || !id || (retrying && failed?.tries === tries)) return null;

  // A new element for each try: the one that failed keeps its broken icon
  // even when given the same URL again.
  const shown = kept ?? { id, src, key: retrying ? `retry-${tries}` : 'first' };
  // The signal's count when this element began, not when it fails: one cut
  // off in the background may only report it once the app is back, after the
  // signal (as useRetryAttempt).
  const element = `${shown.key} ${shown.src}`;
  if (began.current?.element !== element) {
    began.current = { element, tries: useRetrySignal.getState().tries };
  }
  const startedAt = began.current.tries;
  return {
    key: shown.key,
    src: shown.src,
    onError: () => {
      setLoaded(undefined);
      setFailed({ src: shown.src, tries: startedAt });
    },
    onLoad: () => setLoaded(shown),
    loaded: !!kept,
  };
}
