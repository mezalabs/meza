import type { PaneContent } from '@meza/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { useNavigationStore } from './navigation.ts';
import { closeServerScreens, useTilingStore } from './tiling.ts';

const channels = new Set(['c1', 'c2']);

function layout(panes: Record<string, PaneContent>) {
  const ids = Object.keys(panes);
  let root: ReturnType<typeof useTilingStore.getState>['root'] = {
    type: 'pane',
    id: ids[0] as string,
  };
  for (const id of ids.slice(1))
    root = {
      type: 'split',
      direction: 'horizontal',
      ratio: 0.5,
      first: root,
      second: { type: 'pane', id },
    };
  useTilingStore.setState({
    root,
    panes,
    focusedPaneId: ids[0] as string,
    overlayContent: null,
  });
}

describe('closeServerScreens', () => {
  beforeEach(() => useNavigationStore.getState().reset());

  it("closes the server's panes and keeps the rest", () => {
    layout({
      a: { type: 'channel', channelId: 'c1' },
      b: { type: 'dm', conversationId: 'd1' },
      c: { type: 'voice', channelId: 'c2' },
      d: { type: 'serverSettings', serverId: 's1' },
      e: { type: 'channel', channelId: 'other' },
    });
    closeServerScreens('s1', channels);
    const { panes, focusedPaneId } = useTilingStore.getState();
    expect(Object.keys(panes).sort()).toEqual(['b', 'e']);
    expect(panes).toHaveProperty(focusedPaneId);
  });

  it('empties the last pane instead of removing it', () => {
    layout({ a: { type: 'space', channelId: 'c1' } });
    closeServerScreens('s1', channels);
    expect(useTilingStore.getState().panes).toEqual({ a: { type: 'empty' } });
  });

  it("closes an overlay for the server's channel or category", () => {
    for (const overlay of [
      { type: 'channelSettings', serverId: 's1', channelId: 'c1' },
      { type: 'categorySettings', serverId: 's1', channelGroupId: 'g1' },
    ] satisfies PaneContent[]) {
      layout({ a: { type: 'empty' } });
      useTilingStore.getState().setOverlay(overlay);
      closeServerScreens('s1', channels);
      expect(useTilingStore.getState().overlayContent).toBeNull();
    }
  });

  it("leaves another server's overlay open", () => {
    layout({ a: { type: 'empty' } });
    const overlay: PaneContent = {
      type: 'channelSettings',
      serverId: 's2',
      channelId: 'x',
    };
    useTilingStore.getState().setOverlay(overlay);
    closeServerScreens('s1', channels);
    expect(useTilingStore.getState().overlayContent).toEqual(overlay);
  });

  it('closes the mobile slide-over and what is open over it', () => {
    layout({ a: { type: 'empty' } });
    const nav = useNavigationStore.getState();
    nav.selectServer('s1');
    nav.openMobileChannel({ type: 'channel', channelId: 'c2' });
    nav.openMobileOverlay('members');
    closeServerScreens('s1', channels);
    const after = useNavigationStore.getState();
    expect(after.mobileActiveChannel).toBeNull();
    expect(after.mobileOverlay).toBeNull();
    expect(after.selectedServerId).toBeNull();
    expect(after.showDMs).toBe(true);
  });

  it('keeps the mobile slide-over for something else', () => {
    layout({ a: { type: 'empty' } });
    const nav = useNavigationStore.getState();
    nav.selectServer('s2');
    nav.openMobileChannel({ type: 'dm', conversationId: 'd1' });
    nav.openMobileOverlay('pins');
    closeServerScreens('s1', channels);
    const after = useNavigationStore.getState();
    expect(after.mobileActiveChannel).toEqual({
      type: 'dm',
      conversationId: 'd1',
    });
    expect(after.mobileOverlay).toBe('pins');
    expect(after.selectedServerId).toBe('s2');
  });
});
