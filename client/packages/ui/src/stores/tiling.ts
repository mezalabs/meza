import {
  allPaneIds,
  type Channel,
  ChannelType,
  type DropPosition,
  findChannel,
  movePane as movePaneInTree,
  onServerForgotten,
  type PaneContent,
  type PaneId,
  paneCount,
  removePane,
  type SplitDirection,
  splitPane,
  type TilingNode,
  type TreePath,
  updateRatio,
  useAuthStore,
  useChannelStore,
  useVoiceStore,
} from '@meza/core';
import { nanoid } from 'nanoid';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { isMobileViewport, useMobile } from '../hooks/useMobile.ts';
import { useNavigationStore } from './navigation.ts';

export const MAX_PANES = 8;
const INITIAL_PANE_ID = 'initial';

export interface TilingState {
  root: TilingNode;
  focusedPaneId: PaneId;
  panes: Record<PaneId, PaneContent>;
  overlayContent: PaneContent | null;
}

export interface TilingActions {
  focusPane: (id: PaneId) => void;
  splitFocused: (
    direction: SplitDirection,
    content?: PaneContent,
    before?: boolean,
  ) => void;
  closeFocused: () => void;
  closePane: (id: PaneId) => void;
  closePanesMatching: (predicate: (content: PaneContent) => boolean) => void;
  updateRatio: (path: TreePath, ratio: number) => void;
  setPaneContent: (id: PaneId, content: PaneContent) => void;
  resetLayout: () => void;
  moveFocus: (direction: 'left' | 'right' | 'up' | 'down') => void;
  cycleFocus: () => void;
  setOverlay: (content: PaneContent) => void;
  closeOverlay: () => void;
  swapPanes: (sourceId: PaneId, targetId: PaneId) => void;
  movePane: (
    sourceId: PaneId,
    targetId: PaneId,
    position: Exclude<DropPosition, 'center'>,
  ) => void;
  splitAtPane: (
    targetId: PaneId,
    content: PaneContent,
    position: Exclude<DropPosition, 'center'>,
  ) => void;
}

export const useTilingStore = create<TilingState & TilingActions>()(
  immer((set, get) => ({
    root: { type: 'pane', id: INITIAL_PANE_ID },
    focusedPaneId: INITIAL_PANE_ID,
    panes: { [INITIAL_PANE_ID]: { type: 'empty' } },
    overlayContent: null,

    focusPane: (id) => {
      set((state) => {
        state.focusedPaneId = id;
      });
    },

    splitFocused: (direction, content, before) => {
      const simpleMode = useAuthStore.getState().user?.simpleMode ?? false;
      if (simpleMode) {
        if (content) {
          set((state) => {
            state.panes[state.focusedPaneId] = content;
          });
        }
        return;
      }
      set((state) => {
        const { root, focusedPaneId } = state;
        if (paneCount(root) >= MAX_PANES) return;

        const newId = nanoid(8);
        state.root = splitPane(root, focusedPaneId, direction, newId, before);
        state.panes[newId] = content ?? { type: 'empty' };
        state.focusedPaneId = newId;
      });
    },

    closeFocused: () => {
      const { focusedPaneId } = get();
      get().closePane(focusedPaneId);
    },

    closePane: (id) => {
      set((state) => {
        const { root } = state;
        const ids = allPaneIds(root);

        // Last pane: reset to empty instead of removing
        if (ids.length <= 1) {
          state.panes[id] = { type: 'empty' };
          return;
        }

        const newRoot = removePane(root, id);
        if (!newRoot) return;

        delete state.panes[id];
        state.root = newRoot;

        // Move focus to a remaining pane if the closed pane was focused
        if (state.focusedPaneId === id) {
          const remaining = allPaneIds(newRoot);
          state.focusedPaneId = remaining[0] ?? state.focusedPaneId;
        }
      });
    },

    closePanesMatching: (predicate) => {
      set((state) => {
        const toClose = Object.entries(state.panes)
          .filter(([, content]) => predicate(content))
          .map(([id]) => id);

        for (const id of toClose) {
          const ids = allPaneIds(state.root);
          if (ids.length <= 1) {
            state.panes[id] = { type: 'empty' };
            continue;
          }
          const newRoot = removePane(state.root, id);
          if (!newRoot) continue;
          delete state.panes[id];
          state.root = newRoot;
          if (state.focusedPaneId === id) {
            const remaining = allPaneIds(newRoot);
            state.focusedPaneId = remaining[0] ?? state.focusedPaneId;
          }
        }
      });
    },

    updateRatio: (path, ratio) => {
      set((state) => {
        state.root = updateRatio(state.root, path, ratio);
      });
    },

    setPaneContent: (id, content) => {
      set((state) => {
        state.panes[id] = content;
        // Dismiss overlay when navigating to new content so it doesn't block the view.
        state.overlayContent = null;
      });
    },

    resetLayout: () => {
      set((state) => {
        const focusedContent = state.panes[state.focusedPaneId] ?? {
          type: 'empty' as const,
        };
        const newId = nanoid(8);
        state.root = { type: 'pane', id: newId };
        state.panes = { [newId]: focusedContent };
        state.focusedPaneId = newId;
      });
    },

    moveFocus: (direction) => {
      const { focusedPaneId } = get();
      const paneElements =
        document.querySelectorAll<HTMLElement>('[data-pane-id]');
      const rects = new Map<string, DOMRect>();

      for (const el of paneElements) {
        const id = el.dataset.paneId;
        if (id) rects.set(id, el.getBoundingClientRect());
      }

      const focusedRect = rects.get(focusedPaneId);
      if (!focusedRect) return;

      const focusedCenter = {
        x: focusedRect.left + focusedRect.width / 2,
        y: focusedRect.top + focusedRect.height / 2,
      };

      let bestId: string | null = null;
      let bestDistance = Infinity;

      for (const [id, rect] of rects) {
        if (id === focusedPaneId) continue;

        const center = {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };

        const isValid =
          (direction === 'left' && center.x < focusedCenter.x) ||
          (direction === 'right' && center.x > focusedCenter.x) ||
          (direction === 'up' && center.y < focusedCenter.y) ||
          (direction === 'down' && center.y > focusedCenter.y);

        if (!isValid) continue;

        const dx = center.x - focusedCenter.x;
        const dy = center.y - focusedCenter.y;
        const distance = Math.sqrt(dx * dx + dy * dy);

        if (distance < bestDistance) {
          bestDistance = distance;
          bestId = id;
        }
      }

      if (bestId) {
        set((state) => {
          state.focusedPaneId = bestId;
        });
      }
    },

    cycleFocus: () => {
      set((state) => {
        const ids = allPaneIds(state.root);
        const currentIndex = ids.indexOf(state.focusedPaneId);
        const nextIndex = (currentIndex + 1) % ids.length;
        state.focusedPaneId = ids[nextIndex] ?? state.focusedPaneId;
      });
    },

    setOverlay: (content) => {
      set((state) => {
        state.overlayContent = content;
      });
    },

    closeOverlay: () => {
      set((state) => {
        state.overlayContent = null;
      });
    },

    swapPanes: (sourceId, targetId) => {
      set((state) => {
        const sourceContent = state.panes[sourceId];
        const targetContent = state.panes[targetId];
        if (!sourceContent || !targetContent) return;
        state.panes[sourceId] = targetContent;
        state.panes[targetId] = sourceContent;
        state.focusedPaneId = targetId;
      });
    },

    movePane: (sourceId, targetId, position) => {
      set((state) => {
        const newRoot = movePaneInTree(
          state.root,
          sourceId,
          targetId,
          position,
        );
        if (!newRoot) return;
        state.root = newRoot;
        state.focusedPaneId = sourceId;
      });
    },

    splitAtPane: (targetId, content, position) => {
      const simpleMode = useAuthStore.getState().user?.simpleMode ?? false;
      if (simpleMode) {
        set((state) => {
          state.panes[targetId] = content;
        });
        return;
      }
      set((state) => {
        if (paneCount(state.root) >= MAX_PANES) {
          state.panes[targetId] = content;
          state.focusedPaneId = targetId;
          return;
        }
        const newId = nanoid(8);
        const direction: SplitDirection =
          position === 'left' || position === 'right'
            ? 'horizontal'
            : 'vertical';
        const before = position === 'left' || position === 'top';
        state.root = splitPane(state.root, targetId, direction, newId, before);
        state.panes[newId] = content;
        state.focusedPaneId = newId;
      });
    },
  })),
);

export function useSimpleMode(): boolean {
  const userPref = useAuthStore((s) => s.user?.simpleMode ?? false);
  const isMobile = useMobile();
  return isMobile || userPref;
}

/**
 * Open a user's profile as an overlay on top of all panes. `serverId` is
 * the server it was opened from: the profile then shows their roles there
 * and when they joined.
 */
export function openProfilePane(
  userId: string,
  opts: { serverId?: string } = {},
) {
  useTilingStore.getState().setOverlay({
    type: 'profile',
    userId,
    ...(opts.serverId ? { serverId: opts.serverId } : {}),
  });
}

/** Edit your own profile: Settings, on its Profile page. */
export function openProfileEditor() {
  useTilingStore
    .getState()
    .setOverlay({ type: 'settings', section: 'profile' });
}

/**
 * Open a server's settings in the focused pane, optionally on one section,
 * and select that server in the sidebar.
 */
export function openServerSettingsPane(serverId: string, section?: string) {
  useNavigationStore.getState().selectServer(serverId);
  const tiling = useTilingStore.getState();
  tiling.setPaneContent(tiling.focusedPaneId, {
    type: 'serverSettings',
    serverId,
    ...(section ? { section } : {}),
  });
}

/**
 * What a channel link opens. A voice channel opens without joining the call.
 * On a phone its view only exists during the call, so its chat opens instead.
 */
export function channelLinkContent(
  channel: Pick<Channel, 'id' | 'type' | 'voiceTextChannelId'>,
  isMobile: boolean,
  connectedChannelId: string | null,
): PaneContent {
  if (channel.type !== ChannelType.VOICE)
    return { type: 'channel', channelId: channel.id };
  if (
    isMobile &&
    connectedChannelId !== channel.id &&
    channel.voiceTextChannelId
  )
    return { type: 'channel', channelId: channel.voiceTextChannelId };
  return { type: 'voice', channelId: channel.id };
}

/**
 * Open a channel the user can see in the focused pane, and select its server
 * in the sidebar.
 */
export function openChannelLink(channelId: string) {
  const channel = findChannel(useChannelStore.getState(), channelId);
  if (!channel) return;
  useNavigationStore.getState().selectServer(channel.serverId);
  const tiling = useTilingStore.getState();
  tiling.setPaneContent(
    tiling.focusedPaneId,
    channelLinkContent(
      channel,
      isMobileViewport(),
      useVoiceStore.getState().channelId,
    ),
  );
}

/**
 * Open channel settings as an overlay on top of all panes.
 */
export function openChannelSettingsPane(serverId: string, channelId: string) {
  useTilingStore.getState().setOverlay({
    type: 'channelSettings',
    serverId,
    channelId,
  });
}

/**
 * Open category settings (overview, permissions, danger zone) as an overlay
 * on top of all panes.
 */
export function openCategorySettingsPane(
  serverId: string,
  channelGroupId: string,
) {
  useTilingStore.getState().setOverlay({
    type: 'categorySettings',
    serverId,
    channelGroupId,
  });
}

/**
 * Open a channel's Space: focus the pane already showing it, or open it
 * beside the focused pane so the chat stays in view.
 */
export function openSpacePane(channelId: string, folderId?: string) {
  const store = useTilingStore.getState();
  for (const [paneId, content] of Object.entries(store.panes)) {
    if (content.type === 'space' && content.channelId === channelId) {
      store.focusPane(paneId);
      if (folderId && content.folderId !== folderId) {
        store.setPaneContent(paneId, { type: 'space', channelId, folderId });
      }
      return;
    }
  }
  const content: PaneContent = { type: 'space', channelId, folderId };
  if (Object.keys(store.panes).length >= MAX_PANES) {
    store.setPaneContent(store.focusedPaneId, content);
    return;
  }
  store.splitFocused('horizontal', content);
}

/**
 * Show a channel in a pane, preferring one that already shows it, and
 * return that pane's ID. Otherwise it opens beside `fallbackPaneId` (or
 * the focused pane), replacing it only when no more panes fit.
 */
export function showChannelPane(
  channelId: string,
  fallbackPaneId?: string,
): string {
  const store = useTilingStore.getState();
  for (const [paneId, content] of Object.entries(store.panes)) {
    if (content.type === 'channel' && content.channelId === channelId) {
      store.focusPane(paneId);
      return paneId;
    }
  }
  const content: PaneContent = { type: 'channel', channelId };
  if (fallbackPaneId) store.focusPane(fallbackPaneId);
  const before = Object.keys(store.panes).length;
  if (before < MAX_PANES) {
    // Open beside the pane asking (e.g. a Space) rather than replacing it.
    store.splitFocused('horizontal', content, true);
    const after = useTilingStore.getState();
    if (Object.keys(after.panes).length > before) return after.focusedPaneId;
  }
  const target = useTilingStore.getState().focusedPaneId;
  store.setPaneContent(target, content);
  return target;
}

/**
 * Close all panes showing a specific channel (channel view, channel settings, voice).
 * Used when a channel is deleted to clean up stale panes.
 */
export function closeChannelPanes(channelId: string) {
  useTilingStore
    .getState()
    .closePanesMatching(
      (content) =>
        (content.type === 'channel' && content.channelId === channelId) ||
        (content.type === 'channelSettings' &&
          content.channelId === channelId) ||
        (content.type === 'voice' && content.channelId === channelId) ||
        (content.type === 'screenShare' && content.channelId === channelId) ||
        (content.type === 'space' && content.channelId === channelId),
    );
}

/**
 * Close any panes or overlay showing a specific category's settings.
 * Used when a category is deleted to clean up stale UI.
 */
export function closeCategoryPanes(channelGroupId: string) {
  const store = useTilingStore.getState();
  const overlay = store.overlayContent;
  if (
    overlay?.type === 'categorySettings' &&
    overlay.channelGroupId === channelGroupId
  ) {
    store.closeOverlay();
  }
  store.closePanesMatching(
    (content) =>
      content.type === 'categorySettings' &&
      content.channelGroupId === channelGroupId,
  );
}

/**
 * Close everything showing a server or one of its channels: panes, the
 * overlay, and on mobile the slide-over with what's open over it. If the
 * server was selected, go to DMs.
 */
export function closeServerScreens(
  serverId: string,
  channelIds: ReadonlySet<string>,
) {
  const belongs = (content: PaneContent) =>
    ('serverId' in content && content.serverId === serverId) ||
    ('channelId' in content &&
      content.channelId !== undefined &&
      channelIds.has(content.channelId));

  const tiling = useTilingStore.getState();
  tiling.closePanesMatching(belongs);
  if (tiling.overlayContent && belongs(tiling.overlayContent))
    tiling.closeOverlay();

  const nav = useNavigationStore.getState();
  if (nav.mobileActiveChannel && belongs(nav.mobileActiveChannel)) {
    nav.closeMobileChannel();
    // Members, pins and Space belong to that channel; user settings don't.
    if (nav.mobileOverlay && nav.mobileOverlay !== 'settings')
      nav.closeMobileOverlay();
  }
  if (nav.selectedServerId === serverId) nav.selectDMs();
}

// Leaving, being kicked or banned, and losing a federated server all end in
// core's forgetServer.
onServerForgotten(closeServerScreens);

/**
 * Show a participant's screen share in a pane: focus the pane already
 * showing them (turned to this share, when given), else split the focused
 * pane, or replace it when the layout is full. Closes the overlay so the
 * stream isn't opened behind it.
 */
export function openScreenSharePane(
  content: Omit<Extract<PaneContent, { type: 'screenShare' }>, 'type'>,
) {
  const tiling = useTilingStore.getState();
  if (tiling.overlayContent) tiling.closeOverlay();

  const existing = Object.entries(tiling.panes).find(
    ([, pane]) =>
      pane.type === 'screenShare' &&
      pane.channelId === content.channelId &&
      pane.participantIdentity === content.participantIdentity,
  )?.[0];
  if (existing) {
    if (content.trackSid) pinScreenShare(existing, content.trackSid);
    tiling.focusPane(existing);
    return;
  }

  const pane = { type: 'screenShare' as const, ...content };
  if (paneCount(tiling.root) >= MAX_PANES)
    tiling.setPaneContent(tiling.focusedPaneId, pane);
  else tiling.splitFocused('horizontal', pane);
}

/** Tie a screen share pane to the share `trackSid` (see PaneContent). */
export function pinScreenShare(paneId: PaneId, trackSid: string) {
  useTilingStore.setState((state) => {
    const pane = state.panes[paneId];
    if (pane?.type === 'screenShare') pane.trackSid = trackSid;
  });
}
