import { type RefObject, useEffect, useState } from 'react';
import { scrollParent } from '../utils/scrollParent.ts';

/**
 * Whether the element behind `ref` is in its scroll container's view,
 * following it in and out as it scrolls. Without IntersectionObserver it
 * counts as on screen.
 */
export function useOnScreen(ref: RefObject<Element | null>): boolean {
  const [onScreen, setOnScreen] = useState(
    () => typeof IntersectionObserver === 'undefined',
  );
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setOnScreen(entry.isIntersecting);
      },
      { root: scrollParent(el) },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return onScreen;
}
