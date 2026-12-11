import { create } from 'zustand';
import { useNavigationStore } from './navigation.ts';

/**
 * The full-screen Space on phones. Back (the header arrow, Android back, the
 * edge swipe) goes up one folder at a time and closes the Space at its top,
 * so the open SpacePane reports how deep it is and how to go up.
 */
interface MobileSpaceState {
  /** Where to open: a folder, and a file in it to point out */
  target: { folderId?: string; entryId?: string } | null;
  /** Bumped on every open, so each open starts at its target, not where the last one was left */
  session: number;
  /** Levels below the Space's top; one Back press each */
  depth: number;
  up: (() => void) | null;
  setNav: (depth: number, up: (() => void) | null) => void;
}

export const useMobileSpaceStore = create<MobileSpaceState>((set) => ({
  target: null,
  session: 0,
  depth: 0,
  up: null,
  setNav: (depth, up) => set({ depth, up }),
}));

/** Open the channel's Space full-screen, optionally at a folder and file. */
export function openMobileSpace(target?: {
  folderId?: string;
  entryId?: string;
}): void {
  useMobileSpaceStore.setState((s) => ({
    target: target ?? null,
    session: s.session + 1,
    depth: 0,
    up: null,
  }));
  useNavigationStore.getState().openMobileOverlay('space');
}

/** Back inside the Space: up a folder, or close it at the top. */
export function mobileSpaceBack(): void {
  const { depth, up } = useMobileSpaceStore.getState();
  if (depth > 0 && up) up();
  else useNavigationStore.getState().closeMobileOverlay();
}
