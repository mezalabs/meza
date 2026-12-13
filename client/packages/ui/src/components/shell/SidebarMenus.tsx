import {
  ChannelType,
  hasPermission,
  memberStanding,
  moveChannel,
  type NotifyLevel,
  type NotifyScope,
  type PaneContent,
  Permissions,
  type Standing,
  useAuthStore,
  useChannelGroupStore,
  useChannelStore,
  useFederationStore,
  useMemberStore,
  useReadStateStore,
  useRoleStore,
  useServerStore,
  useToastStore,
} from '@meza/core';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { MenuView, useMenuSurface } from '../../menus/MenuView.tsx';
import { openMenuDialog } from '../../menus/menuDialogs.tsx';
import {
  categoryMenu,
  channelMenu,
  dmMenu,
  muteMs,
  type NotificationFacts,
  serverMenu,
} from '../../menus/sidebar.ts';
import type { MenuSurface } from '../../menus/types.ts';
import { useDeveloperMode } from '../../stores/developerMode.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import {
  openCategorySettingsPane,
  openChannelSettingsPane,
  useSimpleMode,
  useTilingStore,
} from '../../stores/tiling.ts';
import { useUserMenu } from '../chat/UserMenu.tsx';
import {
  formatMutedUntil,
  LEVELS,
  levelLabel,
  MUTE_DURATIONS,
} from '../notifications/NotificationControls.tsx';
import {
  markChannelRead,
  muteFor,
  savePref,
  unmute,
  useInheritedLevel,
  useNotifyUi,
  useOwnMuted,
  usePref,
} from '../notifications/state.ts';
import { ChannelMembersDialog } from './ChannelMembersDialog.tsx';
import { CreateChannelDialog } from './CreateChannelDialog.tsx';
import { DeleteChannelDialog } from './DeleteChannelDialog.tsx';
import { InviteDialog } from './InviteDialog.tsx';
import { DeleteCategoryDialog, LeaveServerDialog } from './SidebarDialogs.tsx';

const EMPTY: never[] = [];

/** The viewer's roles and permissions in a server, as the server reckons them. */
function useStanding(serverId: string): Standing | undefined {
  const viewerId = useAuthStore((s) => s.user?.id) ?? '';
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);
  const viewer = useMemberStore((s) =>
    s.byServer[serverId]?.find((m) => m.userId === viewerId),
  );
  const roles = useRoleStore((s) => s.byServer[serverId] ?? EMPTY);
  if (viewerId === ownerId)
    return memberStanding({
      serverId,
      userId: viewerId,
      ownerId,
      roleIds: [],
      roles,
    });
  if (!viewer) return undefined;
  return memberStanding({
    serverId,
    userId: viewerId,
    ownerId,
    roleIds: viewer.roleIds,
    roles,
  });
}

const can = (s: Standing | undefined, perm: bigint) =>
  !!s && hasPermission(s.permissions, perm);

/**
 * Mute and level entries for one scope, and the handler for their ids.
 * A DM's preferences are kept under its channel.
 */
function useNotifications(
  type: NotifyScope,
  id: string,
  noun: string,
  level?: { serverId: string; groupId?: string },
): {
  facts: NotificationFacts;
  select: (entryId: string) => boolean;
} {
  const pref = usePref(type, id);
  const muted = useOwnMuted(type, id);
  const inherited = useInheritedLevel(
    type === 'category' ? 'category' : 'channel',
    level?.serverId,
    level?.groupId,
  );
  const facts: NotificationFacts = {
    noun,
    muted,
    mutedHint: muted
      ? `Muted · ${formatMutedUntil(pref?.muteEndsAt).toLowerCase()}`
      : undefined,
    muteDurations: MUTE_DURATIONS,
    level: level
      ? {
          own: pref?.level || undefined,
          inheritLabel:
            type === 'channel' && level.groupId
              ? 'Use category default'
              : 'Use server default',
          inheritedLabel: levelLabel(inherited),
          levels: LEVELS,
        }
      : undefined,
  };
  function select(entryId: string): boolean {
    const ms = muteMs(entryId);
    if (ms !== null) {
      muteFor(type, id, ms);
      return true;
    }
    if (entryId === 'unmute') {
      unmute(type, id);
      return true;
    }
    if (entryId.startsWith('level:')) {
      const v = entryId.slice(6);
      savePref(type, id, { level: v === 'inherit' ? '' : (v as NotifyLevel) });
      return true;
    }
    return false;
  }
  return { facts, select };
}

function copy(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => {});
}

export interface ChannelMenuProps {
  channelId: string;
  serverId: string;
}

/** A server channel's menu body: sidebar rows and their touch sheet. */
export function ChannelMenu({ channelId, serverId }: ChannelMenuProps) {
  const channel = useChannelStore((s) =>
    s.byServer[serverId]?.find((c) => c.id === channelId),
  );
  const groups = useChannelGroupStore((s) => s.byServer[serverId] ?? EMPTY);
  const federated = useFederationStore((s) => !!s.serverIndex[serverId]);
  const standing = useStanding(serverId);
  const devMode = useDeveloperMode((s) => s.enabled);
  const simpleMode = useSimpleMode();
  const { surface } = useMenuSurface();
  const groupId = channel?.channelGroupId ?? '';
  // A voice channel's messages are in its companion text channel.
  const readId = channel?.voiceTextChannelId || channelId;
  const unread = useReadStateStore(
    (s) => (s.byChannel[readId]?.unreadCount ?? 0) > 0,
  );
  const notifications = useNotifications('channel', channelId, 'channel', {
    serverId,
    groupId: groupId || undefined,
  });
  if (!channel) return null;

  const isVoice = channel.type === ChannelType.VOICE;
  const content: PaneContent = isVoice
    ? { type: 'voice', channelId }
    : { type: 'channel', channelId };
  const canManage = !federated && can(standing, Permissions.MANAGE_CHANNELS);

  const entries = channelMenu({
    unread,
    notifications: notifications.facts,
    canInvite: !federated && can(standing, Permissions.CREATE_INVITE),
    canOpenSettings: true,
    canManage,
    isPrivate: channel.isPrivate,
    canSplit: !simpleMode && surface !== 'sheet',
    categories: [...groups]
      .sort((a, b) => a.position - b.position)
      .map((g) => ({ id: g.id, name: g.name })),
    groupId,
    devMode,
  });

  function select(id: string) {
    if (notifications.select(id)) return;
    if (id.startsWith('move:')) {
      moveChannel(serverId, channelId, { groupId: id.slice(5) }).catch(
        (err: unknown) =>
          useToastStore
            .getState()
            .addToast(
              err instanceof Error
                ? err.message
                : 'Could not move the channel.',
              'error',
            ),
      );
      return;
    }
    switch (id) {
      case 'mark-read':
        return markChannelRead(readId);
      case 'invite':
        return openMenuDialog((close) => (
          <InviteDialog
            serverId={serverId}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
      case 'settings':
        return openChannelSettingsPane(serverId, channelId);
      case 'members':
        return openMenuDialog((close) => (
          <ChannelMembersDialog
            channelId={channelId}
            serverId={serverId}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
      case 'copy-id':
        return copy(channelId);
      case 'delete':
        return openMenuDialog((close) => (
          <DeleteChannelDialog
            channelId={channelId}
            channelName={channel?.name ?? ''}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
    }
  }

  return (
    <MenuView
      entries={entries}
      title={isVoice ? channel.name : `#${channel.name}`}
      subtitle={useServerStore.getState().servers[serverId]?.name}
      onSelect={select}
      onCheckedChange={(id) => select(id)}
      renderCustom={(id, s) =>
        id === 'split' ? <SplitItems content={content} surface={s} /> : null
      }
    />
  );
}

interface HoveredSplit {
  direction: 'horizontal' | 'vertical';
  before: boolean;
}

const SPLITS: { label: string; split: HoveredSplit }[] = [
  { label: 'Split left', split: { direction: 'horizontal', before: true } },
  { label: 'Split right', split: { direction: 'horizontal', before: false } },
  { label: 'Split up', split: { direction: 'vertical', before: true } },
  { label: 'Split down', split: { direction: 'vertical', before: false } },
];

const splitItemClass =
  'flex cursor-default items-center gap-2 rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle';

/** Open the channel beside the focused pane, previewing where it goes. */
function SplitItems({
  content,
  surface,
}: {
  content: PaneContent;
  surface: MenuSurface;
}) {
  const [hovered, setHovered] = useState<HoveredSplit | null>(null);
  const M = (
    surface === 'dropdown' ? DropdownMenu : ContextMenu
  ) as typeof ContextMenu;
  return (
    <>
      {SPLITS.map(({ label, split }) => (
        <M.Item
          key={label}
          className={splitItemClass}
          onSelect={() =>
            useTilingStore
              .getState()
              .splitFocused(split.direction, content, split.before || undefined)
          }
          onPointerEnter={() => setHovered(split)}
          onPointerLeave={() => setHovered(null)}
          onFocus={() => setHovered(split)}
          onBlur={() => setHovered(null)}
        >
          {label}
        </M.Item>
      ))}
      {hovered && <SplitPreview hovered={hovered} />}
    </>
  );
}

const GAP = 4;

function SplitPreview({ hovered }: { hovered: HoveredSplit }) {
  const focusedPaneId = useTilingStore((s) => s.focusedPaneId);
  const [rect, setRect] = useState<DOMRect | null>(null);
  useEffect(() => {
    const el = document.querySelector<HTMLElement>(
      `[data-pane-id="${focusedPaneId}"]`,
    );
    setRect(el ? el.getBoundingClientRect() : null);
  }, [focusedPaneId]);
  if (!rect) return null;
  const isH = hovered.direction === 'horizontal';
  const halfW = isH ? (rect.width - GAP) / 2 : rect.width;
  const halfH = isH ? rect.height : (rect.height - GAP) / 2;
  const top = !isH && !hovered.before ? rect.top + halfH + GAP : rect.top;
  const left = isH && !hovered.before ? rect.left + halfW + GAP : rect.left;
  // The menu is transformed while it animates in, which would make a fixed
  // child relative to it; the preview goes on the body instead.
  return createPortal(
    <div
      style={{ position: 'fixed', top, left, width: halfW, height: halfH }}
      className="pointer-events-none z-40 rounded-lg border border-accent/25 bg-accent/8"
    />,
    document.body,
  );
}

export interface CategoryMenuProps {
  groupId: string;
  serverId: string;
}

export function CategoryMenu({ groupId, serverId }: CategoryMenuProps) {
  const group = useChannelGroupStore((s) =>
    s.byServer[serverId]?.find((g) => g.id === groupId),
  );
  const federated = useFederationStore((s) => !!s.serverIndex[serverId]);
  const standing = useStanding(serverId);
  const devMode = useDeveloperMode((s) => s.enabled);
  const notifications = useNotifications('category', groupId, 'category', {
    serverId,
  });
  const name = group?.name ?? 'Category';
  const canManage = !federated && can(standing, Permissions.MANAGE_CHANNELS);

  const entries = categoryMenu({
    notifications: notifications.facts,
    canManage,
    canOpenSettings:
      !federated && (canManage || can(standing, Permissions.MANAGE_ROLES)),
    devMode,
  });

  function select(id: string) {
    if (notifications.select(id)) return;
    switch (id) {
      case 'create-channel':
        return openMenuDialog((close) => (
          <CreateChannelDialog
            serverId={serverId}
            channelGroupId={groupId}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
      case 'settings':
        return openCategorySettingsPane(serverId, groupId);
      case 'copy-id':
        return copy(groupId);
      case 'delete':
        return openMenuDialog((close) => (
          <DeleteCategoryDialog groupId={groupId} name={name} onClose={close} />
        ));
    }
  }

  return (
    <MenuView
      entries={entries}
      title={name}
      subtitle={useServerStore.getState().servers[serverId]?.name}
      onSelect={select}
      onCheckedChange={(id) => select(id)}
    />
  );
}

export interface ServerMenuProps {
  serverId: string;
}

export function ServerMenu({ serverId }: ServerMenuProps) {
  const server = useServerStore((s) => s.servers[serverId]);
  const viewerId = useAuthStore((s) => s.user?.id);
  const federated = useFederationStore((s) => !!s.serverIndex[serverId]);
  const standing = useStanding(serverId);
  const devMode = useDeveloperMode((s) => s.enabled);
  const notifications = useNotifications('server', serverId, 'server');
  const name = server?.name ?? 'Server';
  const isOwner = !!server && server.ownerId === viewerId;

  const entries = serverMenu({
    // A federated server's preferences live on its origin.
    notifications: federated ? undefined : notifications.facts,
    canInvite: !federated && can(standing, Permissions.CREATE_INVITE),
    canOpenSettings:
      !federated &&
      (isOwner ||
        [
          Permissions.MANAGE_SERVER,
          Permissions.MANAGE_ROLES,
          Permissions.MANAGE_CHANNELS,
          Permissions.MANAGE_EMOJIS,
          Permissions.BAN_MEMBERS,
          Permissions.MANAGE_REPORTS,
        ].some((p) => can(standing, p))),
    isOwner,
    devMode,
  });

  function select(id: string) {
    if (notifications.select(id)) return;
    switch (id) {
      case 'invite':
        return openMenuDialog((close) => (
          <InviteDialog
            serverId={serverId}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
      case 'notification-settings':
        return useNotifyUi.getState().openServerDialog(serverId);
      case 'settings': {
        useNavigationStore.getState().selectServer(serverId);
        const tiling = useTilingStore.getState();
        return tiling.setPaneContent(tiling.focusedPaneId, {
          type: 'serverSettings',
          serverId,
        });
      }
      case 'copy-id':
        return copy(serverId);
      case 'leave':
        return openMenuDialog((close) => (
          <LeaveServerDialog
            serverId={serverId}
            serverName={name}
            onClose={close}
          />
        ));
    }
  }

  return (
    <MenuView
      entries={entries}
      title={name}
      onSelect={select}
      onCheckedChange={(id) => select(id)}
    />
  );
}

export interface DmMenuProps {
  channelId: string;
  name: string;
  group: boolean;
  /** The other person in a 1:1 conversation; their menu follows. */
  otherUserId?: string;
}

/** A conversation's menu body; a 1:1 one adds the other person's menu. */
export function DmMenu(props: DmMenuProps) {
  return props.otherUserId ? (
    <OneToOneMenu {...props} otherUserId={props.otherUserId} />
  ) : (
    <ConversationMenu {...props} />
  );
}

function useConversation({ channelId, group }: DmMenuProps) {
  const devMode = useDeveloperMode((s) => s.enabled);
  const unread = useReadStateStore(
    (s) => (s.byChannel[channelId]?.unreadCount ?? 0) > 0,
  );
  const notifications = useNotifications(
    'channel',
    channelId,
    group ? 'group' : 'conversation',
  );
  return {
    entries: dmMenu({ unread, notifications: notifications.facts, devMode }),
    select(id: string) {
      if (notifications.select(id)) return;
      if (id === 'mark-read') markChannelRead(channelId);
      if (id === 'copy-id') copy(channelId);
    },
  };
}

function ConversationMenu(props: DmMenuProps) {
  const { entries, select } = useConversation(props);
  return (
    <MenuView
      entries={entries}
      title={props.name}
      subtitle={props.group ? 'Group message' : 'Direct message'}
      onSelect={select}
    />
  );
}

function OneToOneMenu(props: DmMenuProps & { otherUserId: string }) {
  const conversation = useConversation(props);
  const person = useUserMenu({ userId: props.otherUserId });
  const entries = [
    ...conversation.entries,
    // Already in the conversation; and the person's id is told apart.
    ...person.entries
      .filter((e) => e.id !== 'message')
      .map((e) => (e.id === 'copy-id' ? { ...e, id: 'copy-user-id' } : e)),
  ];
  return (
    <MenuView
      {...person}
      entries={entries}
      title={props.name}
      subtitle="Direct message"
      onSelect={(id) => {
        if (id === 'copy-user-id') return person.onSelect('copy-id');
        if (
          conversation.entries.some((e) => e.id === id) ||
          id.startsWith('mute:') ||
          id === 'unmute'
        )
          return conversation.select(id);
        person.onSelect(id);
      }}
    />
  );
}
