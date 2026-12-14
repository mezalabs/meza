import {
  anchorCorrection,
  anchorRowIndex,
  loadNewerMessages,
  loadOlderMessages,
  pagingNeed,
  type ScrollAnchor,
  useMessageStore,
} from '@meza/core';
import { type RefObject, useCallback, useEffect, useRef } from 'react';

/**
 * How long paging holds off after a jump. Prepending a page corrects
 * scrollTop, which would cut a jump's smooth scroll short of its target.
 */
const JUMP_SETTLE_MS = 800;

/** Rows remembered as anchors, so one trimmed or deleted has fallbacks. */
const ANCHOR_ROWS = 4;

const ROW_SELECTOR = '[data-message-id]';

/**
 * Scroll position and history paging for a channel's message list.
 *
 * Loads an older page when the reader nears the top and, while the window
 * stops short of the present, a newer one near the bottom. Keeps the view
 * still while content above it changes: pages prepended, images and embeds
 * growing once loaded, messages decrypted, the window trimmed. Browsers'
 * own scroll anchoring can't do this everywhere (WebKit lacks it, and
 * Chrome's skips a list scrolled to exactly 0), so the list sets
 * `overflow-anchor: none` and this keeps its own: the first rows on screen
 * and their offsets, restored after every change.
 *
 * At the live end, a reader near the bottom stays pinned to it instead.
 */
export function useHistoryScroll({
  channelId,
  scrollRef,
  contentRef,
  wasNearBottomRef,
}: {
  channelId: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** The element holding the rows; observed for size changes. */
  contentRef: RefObject<HTMLDivElement | null>;
  wasNearBottomRef: RefObject<boolean>;
}) {
  const anchorsRef = useRef<ScrollAnchor[]>([]);
  /** Opening a channel starts at its bottom, whatever window it holds. */
  const enteringRef = useRef(true);
  const settleUntilRef = useRef(0);
  const epochRef = useRef(0);
  const rafRef = useRef(0);
  const settleTimerRef = useRef(0);

  const capture = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const rows = el.querySelectorAll<HTMLElement>(ROW_SELECTOR);
    const box = el.getBoundingClientRect();
    const top = box.top;
    const first = anchorRowIndex(
      rows.length,
      (i) => rows[i].getBoundingClientRect().top,
      top,
      box.bottom,
    );
    const anchors: ScrollAnchor[] = [];
    if (first >= 0) {
      const end = Math.min(rows.length, first + ANCHOR_ROWS);
      for (let i = first; i < end; i++) {
        const id = rows[i].dataset.messageId;
        if (id) {
          anchors.push({
            id,
            offset: rows[i].getBoundingClientRect().top - top,
          });
        }
      }
    }
    anchorsRef.current = anchors;
  }, [scrollRef]);

  const restore = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    for (const anchor of anchorsRef.current) {
      const row = el.querySelector(
        `[data-message-id="${CSS.escape(anchor.id)}"]`,
      );
      if (!row) continue;
      const delta = anchorCorrection(
        anchor,
        row.getBoundingClientRect().top - top,
      );
      // Writing scrollTop stops a smooth scroll or fling; only when needed.
      if (Math.abs(delta) >= 0.5) el.scrollTop += delta;
      return;
    }
  }, [scrollRef]);

  const maybeLoad = useCallback(() => {
    const el = scrollRef.current;
    if (!el || performance.now() < settleUntilRef.current) return;
    const s = useMessageStore.getState();
    if (!s.byChannel[channelId]?.length) return;
    const paging = s.paging[channelId];
    const need = pagingNeed({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      hasOlder: !!s.hasMore[channelId],
      hasNewer: !!s.hasMoreAfter[channelId],
      olderBusy: !!paging?.older,
      newerBusy: !!paging?.newer,
    });
    if (need.older) void loadOlderMessages(channelId);
    if (need.newer) void loadNewerMessages(channelId);
  }, [channelId, scrollRef]);

  /** Hold paging while a jump's scroll plays out, then check again. */
  const settle = useCallback(() => {
    settleUntilRef.current = performance.now() + JUMP_SETTLE_MS;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(maybeLoad, JUMP_SETTLE_MS + 50);
  }, [maybeLoad]);

  /** Put the view back where the reader had it after content changed. */
  const keepPosition = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const s = useMessageStore.getState();
    const epoch = s.jumpEpoch[channelId] ?? 0;
    if (epoch !== epochRef.current) {
      // A jump replaced the window: the old anchors mean nothing now, and
      // whoever jumped scrolls to the target.
      epochRef.current = epoch;
      anchorsRef.current = [];
      settle();
    }
    const atLiveEnd = !s.hasMoreAfter[channelId];
    if (enteringRef.current || (wasNearBottomRef.current && atLiveEnd)) {
      el.scrollTop = el.scrollHeight;
      if (s.byChannel[channelId]?.length) enteringRef.current = false;
    } else {
      restore();
    }
    capture();
  }, [channelId, scrollRef, wasNearBottomRef, restore, capture, settle]);

  /** Call after each render that may have changed the rows. */
  const afterRender = useCallback(() => {
    keepPosition();
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(maybeLoad);
  }, [keepPosition, maybeLoad]);

  /** Call from the list's scroll handler. */
  const onScroll = useCallback(() => {
    capture();
    maybeLoad();
  }, [capture, maybeLoad]);

  /** Call when the view switches channel, before it renders the new one. */
  const reset = useCallback(() => {
    enteringRef.current = true;
    anchorsRef.current = [];
    settleUntilRef.current = 0;
    clearTimeout(settleTimerRef.current);
    epochRef.current = useMessageStore.getState().jumpEpoch[channelId] ?? 0;
  }, [channelId]);

  // Size changes after render: images and embeds loading, decryption
  // swapping placeholders for text, the paging indicators.
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      keepPosition();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [contentRef, keepPosition]);

  useEffect(
    () => () => {
      cancelAnimationFrame(rafRef.current);
      clearTimeout(settleTimerRef.current);
    },
    [],
  );

  return { afterRender, onScroll, reset, settle };
}
