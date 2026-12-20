import { describe, expect, it } from 'vitest';
import {
  dropTarget,
  groupForSidebar,
  isNoopMove,
  keyboardMoveTarget,
  type MovableChannel,
  planChannelMove,
  sidebarSections,
} from './channel-move.ts';

const TEXT = 1;
const VOICE = 2;

// "id:group" specs in position order; ids starting with "v" are voice
// channels whose hidden companion is the same id plus "t".
function chans(...specs: string[]): MovableChannel[] {
  return specs.map((s, i) => {
    const [id, group] = s.split(':');
    const voice = id.startsWith('v') && !id.endsWith('t');
    return {
      id,
      type: voice ? VOICE : TEXT,
      position: i,
      channelGroupId: group || undefined,
      voiceTextChannelId: voice ? `${id}t` : undefined,
      permissionsSynced: true,
    };
  });
}

const ids = (cs: MovableChannel[] | null) => cs?.map((c) => c.id).join(' ');

// The same fixture as the server's TestPlanChannelMove.
const base = chans('a:', 'b:', 'c:g1', 'd:g1', 'v1:g1', 'v1t:g1', 'e:g2');

describe('planChannelMove', () => {
  it.each([
    ['reorder within a category', 'd', 'g1', 'c', 'a b d c v1 v1t e'],
    ['last in its own category', 'c', 'g1', undefined, 'a b d v1 c v1t e'],
    ['into another category', 'a', 'g2', 'e', 'b c d v1 v1t a e'],
    ['last in another category', 'c', 'g2', undefined, 'a b d v1 v1t e c'],
    ['into an empty category', 'c', 'g3', undefined, 'a b d v1 v1t e c'],
    ['out to no category', 'e', '', 'a', 'e a b c d v1 v1t'],
    ['voice channel, companion stays put', 'v1', 'g1', 'c', 'a b v1 c d v1t e'],
  ])('%s', (_, channel, groupId, before, want) => {
    const got = planChannelMove(base, channel, {
      groupId,
      beforeChannelId: before,
    });
    expect(ids(got)).toBe(want);
    expect(got?.map((c) => c.position)).toEqual(got?.map((_, i) => i));
  });

  it.each([
    ['anchor in another category', 'a', 'g2', 'c'],
    ['anchor is a companion', 'a', 'g1', 'v1t'],
    ['anchor is itself', 'c', 'g1', 'c'],
    ['unknown anchor', 'c', 'g1', 'zz'],
    ['companion', 'v1t', 'g2', undefined],
    ['unknown channel', 'zz', 'g1', undefined],
  ])('rejects %s', (_, channel, groupId, before) => {
    expect(
      planChannelMove(base, channel, { groupId, beforeChannelId: before }),
    ).toBeNull();
  });

  it('regroups the moved channel and its companion, unsynced', () => {
    const got = planChannelMove(base, 'v1', { groupId: 'g2' }) ?? [];
    const byId = Object.fromEntries(got.map((c) => [c.id, c]));
    expect(byId.v1.channelGroupId).toBe('g2');
    expect(byId.v1t.channelGroupId).toBe('g2');
    expect(byId.v1.permissionsSynced).toBe(false);
    expect(byId.c.permissionsSynced).toBe(true);
  });

  it('clears the category when moving out', () => {
    const got = planChannelMove(base, 'c', { groupId: '' }) ?? [];
    expect(got.find((c) => c.id === 'c')?.channelGroupId).toBeUndefined();
  });

  it('keeps a reorder within a category synced', () => {
    const got = planChannelMove(base, 'd', {
      groupId: 'g1',
      beforeChannelId: 'c',
    });
    expect(got?.find((c) => c.id === 'd')?.permissionsSynced).toBe(true);
  });
});

describe('isNoopMove', () => {
  it('spots a drop back where it was', () => {
    expect(isNoopMove(base, 'c', { groupId: 'g1', beforeChannelId: 'd' })).toBe(
      true,
    );
    expect(isNoopMove(base, 'e', { groupId: 'g2' })).toBe(true);
    expect(
      isNoopMove(base, 'c', { groupId: 'g1', beforeChannelId: 'v1' }),
    ).toBe(false);
    expect(isNoopMove(base, 'c', { groupId: 'g2' })).toBe(false);
  });
});

describe('sidebarSections', () => {
  const mixed = chans('a:', 'v0:', 'v0t:', 'b:', 'c:g1', 'v1:g1', 'v1t:g1');
  it('splits ungrouped channels by kind and hides companions', () => {
    expect(sidebarSections(mixed, ['g1', 'g2'], TEXT)).toEqual([
      { groupId: '', channelIds: ['a', 'b'] },
      { groupId: 'g1', channelIds: ['c', 'v1'] },
      { groupId: 'g2', channelIds: [] },
    ]);
    expect(sidebarSections(mixed, ['g1'], VOICE)[0]).toEqual({
      groupId: '',
      channelIds: ['v0'],
    });
  });
});

describe('dropTarget', () => {
  const sections = sidebarSections(base, ['g1', 'g2', 'g3'], TEXT);
  it('drops before or after a row', () => {
    expect(
      dropTarget(sections, 'a', { groupId: 'g1', channelId: 'd' }, false),
    ).toEqual({ groupId: 'g1', beforeChannelId: 'd' });
    expect(
      dropTarget(sections, 'a', { groupId: 'g1', channelId: 'd' }, true),
    ).toEqual({ groupId: 'g1', beforeChannelId: 'v1' });
    expect(
      dropTarget(sections, 'a', { groupId: 'g2', channelId: 'e' }, true),
    ).toEqual({ groupId: 'g2', beforeChannelId: undefined });
  });

  it('skips the dragged channel when it is the next row', () => {
    expect(
      dropTarget(sections, 'd', { groupId: 'g1', channelId: 'c' }, true),
    ).toEqual({ groupId: 'g1', beforeChannelId: 'v1' });
  });

  it('drops on a header at the top of the category', () => {
    expect(dropTarget(sections, 'a', { groupId: 'g1' }, false)).toEqual({
      groupId: 'g1',
      beforeChannelId: 'c',
    });
    expect(dropTarget(sections, 'a', { groupId: 'g3' }, false)).toEqual({
      groupId: 'g3',
      beforeChannelId: undefined,
    });
  });

  it('dropping on its own row is a no-op', () => {
    const t = dropTarget(
      sections,
      'c',
      { groupId: 'g1', channelId: 'c' },
      true,
    );
    expect(isNoopMove(base, 'c', t)).toBe(true);
  });

  it('puts a voice channel dropped on an ungrouped text row with the ungrouped', () => {
    const voiceSections = sidebarSections(base, ['g1', 'g2'], VOICE);
    expect(
      dropTarget(voiceSections, 'v1', { groupId: '', channelId: 'a' }, false),
    ).toEqual({ groupId: '' });
  });
});

describe('keyboardMoveTarget', () => {
  const sections = sidebarSections(base, ['g1', 'g2'], TEXT);
  it('moves past a neighbour', () => {
    expect(keyboardMoveTarget(sections, 'd', -1)).toEqual({
      groupId: 'g1',
      beforeChannelId: 'c',
    });
    expect(keyboardMoveTarget(sections, 'c', 1)).toEqual({
      groupId: 'g1',
      beforeChannelId: 'v1',
    });
    expect(keyboardMoveTarget(sections, 'd', 1)).toEqual({
      groupId: 'g1',
      beforeChannelId: undefined,
    });
  });

  it('crosses into the next or previous category at an edge', () => {
    expect(keyboardMoveTarget(sections, 'v1', 1)).toEqual({
      groupId: 'g2',
      beforeChannelId: 'e',
    });
    expect(keyboardMoveTarget(sections, 'c', -1)).toEqual({ groupId: '' });
    expect(keyboardMoveTarget(sections, 'b', 1)).toEqual({
      groupId: 'g1',
      beforeChannelId: 'c',
    });
  });

  it('stops at the very top and bottom', () => {
    expect(keyboardMoveTarget(sections, 'a', -1)).toBeNull();
    expect(keyboardMoveTarget(sections, 'e', 1)).toBeNull();
  });

  it('applies each step as a real move', () => {
    let channels = base;
    for (let i = 0; i < 3; i++) {
      const t = keyboardMoveTarget(
        sidebarSections(channels, ['g1', 'g2'], TEXT),
        'b',
        1,
      );
      if (!t) throw new Error('no target');
      expect(isNoopMove(channels, 'b', t)).toBe(false);
      channels = planChannelMove(channels, 'b', t) ?? channels;
    }
    // Into g1 at the top, then past c, then past d.
    expect(sidebarSections(channels, ['g1', 'g2'], TEXT)[1].channelIds).toEqual(
      ['c', 'd', 'b', 'v1'],
    );
  });
});

describe('groupForSidebar', () => {
  const ids = (list: MovableChannel[] | undefined) => list?.map((c) => c.id);
  const channels = chans(
    'a',
    'v1:g1',
    'v1t:g1',
    'b:g1',
    'c:hidden',
    'v2:hidden',
  );

  it('lists a channel whose category the viewer cannot see as ungrouped', () => {
    const got = groupForSidebar(channels, ['g1']);
    expect(ids(got.ungroupedText)).toEqual(['a', 'c']);
    expect(ids(got.ungroupedVoice)).toEqual(['v2']);
    expect(ids(got.groupedChannels.get('g1'))).toEqual(['v1', 'b']);
  });

  it('keeps channels in their categories until the categories load', () => {
    const got = groupForSidebar(channels, undefined);
    expect(ids(got.ungroupedText)).toEqual(['a']);
    expect(ids(got.groupedChannels.get('hidden'))).toEqual(['c', 'v2']);
  });
});
