import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type DroppedFiles,
  extractDroppedFiles,
  isExternalFileDrag,
} from '../utils/fileDrop.ts';

// A drag that starts in this window (an image, a link, a Space entry) fires
// dragstart here; one from the OS never does. Tracked once for the window.
let internalDrag = false;
let tracking = false;

function trackInternalDrags() {
  if (tracking || typeof window === 'undefined') return;
  tracking = true;
  window.addEventListener(
    'dragstart',
    () => {
      internalDrag = true;
    },
    true,
  );
  const end = () => {
    internalDrag = false;
  };
  window.addEventListener('dragend', end, true);
  // Bubbling, so drop zones still see the drag as internal when they run.
  window.addEventListener('drop', end);
}

/** Whether this drag event carries files from outside the app. */
export function isExternalFileDragEvent(e: {
  dataTransfer: DataTransfer | null;
}): boolean {
  trackInternalDrags();
  return isExternalFileDrag(e.dataTransfer?.types, internalDrag);
}

/**
 * Stops a file dropped where nothing takes it from opening in the window:
 * a browser would navigate the tab to it. Drop zones call preventDefault
 * first, so their copy cursor stands; everywhere else shows "no drop".
 */
export function useStrayFileDropGuard() {
  useEffect(() => {
    trackInternalDrags();
    const onDragOver = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files'))
        return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    };
    const onDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);
}

interface UseFileDropOptions {
  /** Files dropped while the zone accepts them. */
  onDrop: (dropped: DroppedFiles) => void;
  /**
   * Why the zone refuses files right now, or null when it takes them. A
   * refusing zone still shows its overlay, with the reason, and a
   * "no drop" cursor, so nothing fails after the drop.
   */
  blockedReason?: string | null;
}

/**
 * HTML drag events for a region that takes files from the OS. Spread
 * `props` on the region and show an overlay while `active`. Other drags
 * (text, links, in-app images, Space entries, dnd-kit panes) pass through.
 */
export function useFileDrop({ onDrop, blockedReason }: UseFileDropOptions) {
  const [active, setActive] = useState(false);
  // dragenter and dragleave fire for every child crossed.
  const depth = useRef(0);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  const blockedRef = useRef(blockedReason);
  blockedRef.current = blockedReason;

  useEffect(() => {
    if (!active) return;
    const reset = () => {
      depth.current = 0;
      setActive(false);
    };
    // Leaving the window gives a dragleave with no relatedTarget and no
    // matching event on the region; a drop elsewhere ends it too.
    const onLeave = (e: DragEvent) => {
      if (!e.relatedTarget) reset();
    };
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset);
    return () => {
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset);
    };
  }, [active]);

  const onDragEnter = useCallback((e: React.DragEvent) => {
    if (!isExternalFileDragEvent(e)) return;
    e.preventDefault();
    depth.current++;
    setActive(true);
  }, []);

  const onDragOver = useCallback((e: React.DragEvent) => {
    if (!isExternalFileDragEvent(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = blockedRef.current ? 'none' : 'copy';
  }, []);

  const onDragLeave = useCallback((e: React.DragEvent) => {
    if (!isExternalFileDragEvent(e)) return;
    depth.current = Math.max(0, depth.current - 1);
    if (depth.current === 0) setActive(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    if (!isExternalFileDragEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    depth.current = 0;
    setActive(false);
    if (blockedRef.current) return;
    // Read now: the DataTransfer is emptied once this handler returns.
    onDropRef.current(extractDroppedFiles(e.dataTransfer));
  }, []);

  return {
    active,
    props: { onDragEnter, onDragOver, onDragLeave, onDrop: handleDrop },
  };
}
