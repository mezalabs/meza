import type { PaneContent } from '@meza/core';
import { paneCount } from '@meza/core';
import { describe, expect, it } from 'vitest';
import {
  MAX_PANES,
  openScreenSharePane,
  pinScreenShare,
  useTilingStore,
} from './tiling.ts';

const share = {
  channelId: 'c1',
  participantIdentity: 'alice',
  participantName: 'Alice',
};

function layout(panes: Record<string, PaneContent>, focused?: string) {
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
    focusedPaneId: focused ?? (ids[0] as string),
    overlayContent: null,
  });
}

describe('openScreenSharePane', () => {
  it('splits the focused pane and focuses the stream', () => {
    layout({ a: { type: 'voice', channelId: 'c1' } });
    openScreenSharePane(share);
    const s = useTilingStore.getState();
    expect(paneCount(s.root)).toBe(2);
    expect(s.panes[s.focusedPaneId]).toEqual({ type: 'screenShare', ...share });
  });

  it('focuses the pane already showing the stream', () => {
    layout(
      {
        a: { type: 'voice', channelId: 'c1' },
        b: { type: 'screenShare', ...share },
      },
      'a',
    );
    openScreenSharePane(share);
    const s = useTilingStore.getState();
    expect(paneCount(s.root)).toBe(2);
    expect(s.focusedPaneId).toBe('b');
  });

  it("doesn't treat another channel's pane for the same person as a match", () => {
    layout({
      a: { type: 'voice', channelId: 'c1' },
      b: { type: 'screenShare', ...share, channelId: 'c2' },
    });
    openScreenSharePane(share);
    expect(paneCount(useTilingStore.getState().root)).toBe(3);
  });

  it('replaces the focused pane when the layout is full', () => {
    const panes: Record<string, PaneContent> = {};
    for (let i = 0; i < MAX_PANES; i++)
      panes[`p${i}`] = { type: 'channel', channelId: `t${i}` };
    layout(panes, 'p3');
    openScreenSharePane(share);
    const s = useTilingStore.getState();
    expect(paneCount(s.root)).toBe(MAX_PANES);
    expect(s.focusedPaneId).toBe('p3');
    expect(s.panes.p3).toEqual({ type: 'screenShare', ...share });
  });

  it('closes the overlay so the stream is not hidden behind it', () => {
    layout({ a: { type: 'voice', channelId: 'c1' } });
    useTilingStore.setState({ overlayContent: { type: 'settings' } });
    openScreenSharePane(share);
    expect(useTilingStore.getState().overlayContent).toBeNull();
  });

  it('turns an ended pane to the share it is opened for', () => {
    layout(
      {
        a: { type: 'voice', channelId: 'c1' },
        b: { type: 'screenShare', ...share, trackSid: 'OLD' },
      },
      'a',
    );
    openScreenSharePane({ ...share, trackSid: 'NEW' });
    const s = useTilingStore.getState();
    expect(paneCount(s.root)).toBe(2);
    expect(s.focusedPaneId).toBe('b');
    expect(s.panes.b).toEqual({
      type: 'screenShare',
      ...share,
      trackSid: 'NEW',
    });
  });

  it('keeps the pane on its share when opened without one', () => {
    layout({ b: { type: 'screenShare', ...share, trackSid: 'OLD' } });
    openScreenSharePane(share);
    expect(useTilingStore.getState().panes.b).toMatchObject({
      trackSid: 'OLD',
    });
  });
});

describe('pinScreenShare', () => {
  it('ties a screen share pane to a share, and leaves the overlay be', () => {
    layout({ b: { type: 'screenShare', ...share } });
    useTilingStore.setState({ overlayContent: { type: 'settings' } });
    pinScreenShare('b', 'TR_1');
    const s = useTilingStore.getState();
    expect(s.panes.b).toEqual({
      type: 'screenShare',
      ...share,
      trackSid: 'TR_1',
    });
    expect(s.overlayContent).toEqual({ type: 'settings' });
  });

  it('ignores a pane that is not a screen share', () => {
    layout({ a: { type: 'voice', channelId: 'c1' } });
    pinScreenShare('a', 'TR_1');
    expect(useTilingStore.getState().panes.a).toEqual({
      type: 'voice',
      channelId: 'c1',
    });
  });
});
