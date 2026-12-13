import { useEffect, useRef } from 'react';
import { useImageViewerStore } from '../stores/imageViewer.ts';
import { mobileSpaceBack, useMobileSpaceStore } from '../stores/mobileSpace.ts';
import {
  type NavigationState,
  useNavigationStore,
} from '../stores/navigation.ts';
import {
  createMobileHistorySync,
  type MobileHistorySync,
} from './mobileHistory.helpers.ts';

/**
 * History entries the open mobile layers own: one per layer, plus one per
 * folder level of an open Space (each is one more Back press).
 */
function layerDepth(
  nav: Pick<
    NavigationState,
    'mobileActiveChannel' | 'mobileVoiceFullscreen' | 'mobileOverlay'
  >,
  imageViewerOpen: boolean,
  spaceDepth: number,
): number {
  return (
    (nav.mobileActiveChannel ? 1 : 0) +
    (nav.mobileVoiceFullscreen ? 1 : 0) +
    (nav.mobileOverlay ? 1 : 0) +
    (nav.mobileOverlay === 'space' ? spaceDepth : 0) +
    (imageViewerOpen ? 1 : 0)
  );
}

function currentLayerDepth(): number {
  return layerDepth(
    useNavigationStore.getState(),
    useImageViewerStore.getState().open,
    useMobileSpaceStore.getState().depth,
  );
}

/**
 * Syncs mobile navigation state with the browser history stack.
 * Pushes a synthetic history entry for each layer opened (channel view,
 * overlays, voice fullscreen, image viewer, each Space folder level) and listens for `popstate` to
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
  const spaceDepth = useMobileSpaceStore((s) => s.depth);
  const closeMobileChannel = useNavigationStore((s) => s.closeMobileChannel);
  const closeMobileOverlay = useNavigationStore((s) => s.closeMobileOverlay);
  const closeMobileVoice = useNavigationStore((s) => s.closeMobileVoice);

  const syncRef = useRef<MobileHistorySync | null>(null);
  if (!syncRef.current) syncRef.current = createMobileHistorySync(history);

  const targetDepth = layerDepth(
    { mobileActiveChannel, mobileVoiceFullscreen, mobileOverlay },
    imageViewerOpen,
    spaceDepth,
  );

  // Push or pop history entries to match the open layers
  useEffect(() => {
    syncRef.current?.sync(targetDepth);
  }, [targetDepth]);

  // Handle popstate (Android back / browser back)
  useEffect(() => {
    function handlePopState(_e: PopStateEvent) {
      if (!syncRef.current?.onPopState(currentLayerDepth())) return;

      // Dismiss in priority order: image viewer → overlay → voice → channel
      if (useImageViewerStore.getState().open) {
        useImageViewerStore.getState().closeViewer();
      } else {
        const state = useNavigationStore.getState();
        if (state.mobileOverlay === 'space') {
          mobileSpaceBack();
        } else if (state.mobileOverlay) {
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
