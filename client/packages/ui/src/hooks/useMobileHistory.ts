import { useEffect, useRef } from 'react';
import { useImageViewerStore } from '../stores/imageViewer.ts';
import { useNavigationStore } from '../stores/navigation.ts';
import {
  createMobileHistorySync,
  type MobileHistorySync,
} from './mobileHistory.helpers.ts';

/** Number of open mobile layers, each of which owns one history entry. */
function openLayerCount(): number {
  const nav = useNavigationStore.getState();
  return (
    (nav.mobileActiveChannel ? 1 : 0) +
    (nav.mobileVoiceFullscreen ? 1 : 0) +
    (nav.mobileOverlay ? 1 : 0) +
    (useImageViewerStore.getState().open ? 1 : 0)
  );
}

/**
 * Syncs mobile navigation state with the browser history stack.
 * Pushes a synthetic history entry for each layer opened (channel view,
 * overlays, voice fullscreen, image viewer) and listens for `popstate` to
 * dismiss them, so the Android back button and browser back work.
 *
 * Layers closed from the UI (swipe-back, back arrows, voice disconnect) close
 * through the stores directly; this hook then pops their now-surplus entries,
 * so the stack never holds a stale entry that swallows the next back press.
 */
export function useMobileHistory(): void {
  const mobileActiveChannel = useNavigationStore((s) => s.mobileActiveChannel);
  const mobileOverlay = useNavigationStore((s) => s.mobileOverlay);
  const mobileVoiceFullscreen = useNavigationStore(
    (s) => s.mobileVoiceFullscreen,
  );
  const imageViewerOpen = useImageViewerStore((s) => s.open);
  const closeMobileChannel = useNavigationStore((s) => s.closeMobileChannel);
  const closeMobileOverlay = useNavigationStore((s) => s.closeMobileOverlay);
  const closeMobileVoice = useNavigationStore((s) => s.closeMobileVoice);

  const syncRef = useRef<MobileHistorySync | null>(null);
  if (!syncRef.current) syncRef.current = createMobileHistorySync(history);

  const targetDepth =
    (mobileActiveChannel ? 1 : 0) +
    (mobileVoiceFullscreen ? 1 : 0) +
    (mobileOverlay ? 1 : 0) +
    (imageViewerOpen ? 1 : 0);

  // Push or pop history entries to match the open layers
  useEffect(() => {
    syncRef.current?.sync(targetDepth);
  }, [targetDepth]);

  // Handle popstate (Android back / browser back)
  useEffect(() => {
    function handlePopState(_e: PopStateEvent) {
      if (!syncRef.current?.onPopState(openLayerCount())) return;

      // Dismiss in priority order: image viewer → overlay → voice → channel
      if (useImageViewerStore.getState().open) {
        useImageViewerStore.getState().closeViewer();
      } else {
        const state = useNavigationStore.getState();
        if (state.mobileOverlay) {
          closeMobileOverlay();
        } else if (state.mobileVoiceFullscreen) {
          closeMobileVoice();
        } else if (state.mobileActiveChannel) {
          closeMobileChannel();
        }
      }
    }

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [closeMobileChannel, closeMobileOverlay, closeMobileVoice]);
}
