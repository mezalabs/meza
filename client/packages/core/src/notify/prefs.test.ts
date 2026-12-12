import { create } from '@bufbuild/protobuf';
import { ChannelSchema } from '@meza/gen/meza/v1/models_pb.ts';
import { beforeEach, describe, expect, it } from 'vitest';
import { useChannelStore } from '../store/channels.ts';
import { useNotificationPrefsStore } from '../store/notificationPrefs.ts';
import { channelPlace, decideForMessage, visibleUnreadCount } from './prefs.ts';
import { defaultPref, type NotifyPref, type NotifyScope } from './rules.ts';

function pref(
  scopeType: NotifyScope,
  scopeId: string,
  patch: Partial<NotifyPref>,
): NotifyPref {
  return { ...defaultPref(scopeType, scopeId), ...patch };
}

const msg = (patch: Partial<Parameters<typeof decideForMessage>[0]> = {}) => ({
  channelId: 'general',
  isDM: false,
  currentUserId: 'me',
  mentionedUserIds: [],
  mentionedRoleIds: [],
  mentionEveryone: false,
  ...patch,
});

describe('notification prefs glue', () => {
  beforeEach(() => {
    useChannelStore.getState().reset();
    useChannelStore.getState().setChannels('srv', [
      create(ChannelSchema, {
        id: 'general',
        serverId: 'srv',
        name: 'general',
        channelGroupId: 'cat',
      }),
      create(ChannelSchema, { id: 'loose', serverId: 'srv', name: 'loose' }),
    ]);
    useNotificationPrefsStore.getState().reset();
  });

  it('finds a channel’s server and category, and nothing for a DM', () => {
    expect(channelPlace('general')).toEqual({
      serverId: 'srv',
      categoryId: 'cat',
    });
    expect(channelPlace('loose')).toEqual({
      serverId: 'srv',
      categoryId: undefined,
    });
    expect(channelPlace('dm1')).toEqual({});
  });

  it('applies category over server for a channel', () => {
    const s = useNotificationPrefsStore.getState();
    s.setAll([
      pref('server', 'srv', { level: 'nothing' }),
      pref('category', 'cat', { level: 'all' }),
    ]);
    expect(decideForMessage(msg()).notify).toBe(true);
    expect(decideForMessage(msg({ channelId: 'loose' })).notify).toBe(false);
  });

  it('counts a role mention only for a role the user holds', () => {
    const s = useNotificationPrefsStore.getState();
    s.setAll([pref('server', 'srv', { level: 'mentions_only' })]);
    s.setMyRoles({ srv: ['mods'] });
    expect(decideForMessage(msg({ mentionedRoleIds: ['mods'] }))).toEqual({
      notify: true,
      mention: true,
    });
    expect(
      decideForMessage(msg({ mentionedRoleIds: ['artists'] })).notify,
    ).toBe(false);
    s.setMyRolesForServer('srv', []);
    expect(decideForMessage(msg({ mentionedRoleIds: ['mods'] })).notify).toBe(
      false,
    );
  });

  it('lets a direct mention through a muted category', () => {
    useNotificationPrefsStore
      .getState()
      .setAll([pref('category', 'cat', { muted: true })]);
    expect(decideForMessage(msg()).notify).toBe(false);
    expect(decideForMessage(msg({ mentionEveryone: true })).notify).toBe(false);
    expect(decideForMessage(msg({ mentionedUserIds: ['me'] }))).toEqual({
      notify: true,
      mention: true,
    });
  });

  it('treats DMs as mentions and ignores server settings for them', () => {
    const s = useNotificationPrefsStore.getState();
    s.setAll([pref('global', '', { level: 'mentions_only' })]);
    expect(decideForMessage(msg({ channelId: 'dm1', isDM: true }))).toEqual({
      notify: true,
      mention: true,
    });
    s.setAll([pref('channel', 'dm1', { muted: true })]);
    expect(decideForMessage(msg({ channelId: 'dm1', isDM: true })).notify).toBe(
      false,
    );
    // @everyone and roles never apply in a DM.
    s.setAll([pref('global', '', { level: 'mentions_only' })]);
    s.setMyRoles({ srv: ['mods'] });
    expect(
      decideForMessage(
        msg({
          channelId: 'dm1',
          isDM: true,
          mentionEveryone: true,
          mentionedRoleIds: ['mods'],
        }),
      ),
    ).toEqual({ notify: true, mention: true });
  });

  it('a muted channel shows only mentions that got through', () => {
    const data = { unreadCount: 12, mentionOrDmCount: 1 };
    expect(visibleUnreadCount('general', data)).toBe(12);
    useNotificationPrefsStore
      .getState()
      .setAll([pref('channel', 'general', { muted: true })]);
    expect(visibleUnreadCount('general', data)).toBe(1);
    expect(visibleUnreadCount('general', undefined)).toBe(0);
  });

  it('upsert drops rows that are back to defaults', () => {
    const s = useNotificationPrefsStore.getState();
    s.upsert(pref('channel', 'general', { muted: true }));
    expect(Object.keys(useNotificationPrefsStore.getState().prefs)).toEqual([
      'channel:general',
    ]);
    s.upsert(defaultPref('channel', 'general'));
    expect(useNotificationPrefsStore.getState().prefs).toEqual({});
  });
});
