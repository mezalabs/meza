import { type RefObject, useLayoutEffect } from 'react';

/** Messages kept in view below an overlay, however tall it wants to be. */
const MIN_VISIBLE = 72;

interface Box {
  top: number;
  bottom: number;
}

/**
 * How far an overlay reaches down over the message list, and how tall it may
 * grow: always stopping short of the list's end, so it never reaches the
 * composer and leaves the newest messages in view.
 */
export function overlayFit(overlay: Box, list: Box) {
  return {
    covered: Math.max(
      0,
      Math.ceil(Math.min(overlay.bottom, list.bottom) - list.top),
    ),
    maxHeight: Math.max(0, Math.floor(list.bottom - overlay.top - MIN_VISIBLE)),
  };
}

/**
 * Let a panel float over the top of a message list without moving it.
 *
 * Sets `--overlay-max-h` on the panel, and `--covered-top` on the list's
 * parent. The list starts with a spacer that tall, so its first messages can
 * still be scrolled out from under the panel. The spacer changes what can be
 * scrolled, not what is on screen: scrollTop changes with it, in the same
 * frame. The spacer also makes a short chat scrollable, so a list that shrinks
 * (the composer grew, the window got shorter) is kept at its end if it was there.
 */
export function useTopOverlay({
  overlay,
  scrollRef,
  coveredRef,
  listKey,
}: {
  overlay: HTMLElement | null | undefined;
  scrollRef: RefObject<HTMLElement | null>;
  coveredRef: RefObject<number>;
  /** Changes when scrollRef points at another element. */
  listKey: unknown;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: listKey says scrollRef.current was replaced
  useLayoutEffect(() => {
    const list = scrollRef.current;
    const root = list?.parentElement;
    if (!overlay || !list || !root) return;

    const cover = (covered: number) => {
      if (covered === coveredRef.current) return;
      coveredRef.current = covered;
      const fromEnd = list.scrollHeight - list.scrollTop;
      root.style.setProperty('--covered-top', `${covered}px`);
      list.scrollTop = list.scrollHeight - fromEnd;
    };
    let height = list.clientHeight;
    const update = () => {
      const wasAtEnd = list.scrollHeight - list.scrollTop - height <= 2;
      if (wasAtEnd && list.clientHeight < height) {
        list.scrollTop = list.scrollHeight;
      }
      height = list.clientHeight;
      const listBox = list.getBoundingClientRect();
      const { maxHeight } = overlayFit(
        overlay.getBoundingClientRect(),
        listBox,
      );
      overlay.style.setProperty('--overlay-max-h', `${maxHeight}px`);
      // Measured again, as the new limit may have shrunk it.
      cover(overlayFit(overlay.getBoundingClientRect(), listBox).covered);
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(overlay);
    observer.observe(list);
    return () => {
      observer.disconnect();
      cover(0);
    };
  }, [overlay, scrollRef, coveredRef, listKey]);
}
