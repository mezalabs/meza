import { MediaPriority } from '@meza/core';
import { type RefObject, useEffect, useState } from 'react';
import { screenProximity } from '../utils/screenProximity.ts';

/** The nearest ancestor that scrolls vertically, or null for the viewport. */
function scrollParent(el: Element): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

/**
 * When to load the media behind `ref`, and how urgently: null while it is
 * more than a screen away from what the user can see, then the queue
 * priority it had when it first came that close (visible, or near when just
 * off screen). The value is kept from then on, so a load that has started
 * isn't restarted or cancelled by scrolling.
 *
 * Without IntersectionObserver everything loads at once, as visible.
 */
export function useLoadPriority(ref: RefObject<Element | null>): number | null {
  const [priority, setPriority] = useState<number | null>(() =>
    typeof IntersectionObserver === 'undefined' ? MediaPriority.visible : null,
  );

  useEffect(() => {
    const el = ref.current;
    if (priority !== null || !el) return;
    const root = scrollParent(el);
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry?.isIntersecting) return;
        const view = root
          ? root.getBoundingClientRect()
          : { top: 0, bottom: window.innerHeight };
        const proximity = screenProximity(
          entry.boundingClientRect,
          view,
          view.bottom - view.top,
        );
        if (proximity === 'far') return;
        setPriority(
          proximity === 'visible' ? MediaPriority.visible : MediaPriority.near,
        );
        observer.disconnect();
      },
      // One screen above and below the scroll container counts as near.
      { root, rootMargin: '100% 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, priority]);

  return priority;
}
