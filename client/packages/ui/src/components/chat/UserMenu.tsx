import {
  acceptFriendRequest,
  blockUser,
  cancelFriendRequest,
  createOrGetDMChannel,
  declineFriendRequest,
  listFriendRequests,
  listFriends,
  removeFriend,
  removeTimeout,
  sendFriendRequest,
  setMemberRoles,
  timeoutMember,
  unblockUser,
  useAudioSettingsStore,
  useAuthStore,
  useBlockStore,
  useFriendStore,
  useMemberStore,
  useRoleStore,
  useServerStore,
  useToastStore,
} from '@meza/core';
import { useEffect, useMemo, useState } from 'react';
import { useDisplayName } from '../../hooks/useDisplayName.ts';
import { copyText } from '../../menus/layout.ts';
import { MenuView, type MenuViewProps } from '../../menus/MenuView.tsx';
import { openMenuDialog } from '../../menus/menuDialogs.tsx';
import { timeoutSeconds, userMenu } from '../../menus/user.ts';
import { userServerFacts } from '../../menus/userFacts.ts';
import { voiceEntries } from '../../menus/voice.ts';
import { useDeveloperMode } from '../../stores/developerMode.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import { openProfilePane, useTilingStore } from '../../stores/tiling.ts';
import { roleColorHex } from '../../utils/color.ts';
import { ReportModal } from '../shared/ReportModal.tsx';
import { useWatchStream } from '../voice/StreamPreviewHoverCard.tsx';
import { BanMemberDialog } from './BanMemberDialog.tsx';
import { KickMemberDialog } from './KickMemberDialog.tsx';
import { NicknameDialog } from './NicknameDialog.tsx';

const EMPTY: never[] = [];

export interface UserMenuProps {
  userId: string;
  /** The server the person is seen in; omit in DMs and friends. */
  serverId?: string;
  /** Set where the person is shown in a voice channel. */
  voice?: { channelId: string; channelName?: string; streaming: boolean };
}

/** Opens (or creates) the DM with a user and shows it in the focused pane. */
export function openDM(userId: string) {
  createOrGetDMChannel(userId)
    .then((res) => {
      const channelId = res.dmChannel?.channel?.id;
      if (!channelId) return;
      useNavigationStore.getState().selectDMs();
      const tiling = useTilingStore.getState();
      tiling.setPaneContent(tiling.focusedPaneId, {
        type: 'dm',
        conversationId: channelId,
      });
    })
    .catch(() => {});
}

function refreshFriends() {
  listFriends().catch(() => {});
  listFriendRequests().catch(() => {});
}

/** A person's menu body, the same in every place they appear. */
export function UserMenu(props: UserMenuProps) {
  return <MenuView {...useUserMenu(props)} />;
}

/** A person's entries and handlers, for a body that adds its own. */
export function useUserMenu({
  userId,
  serverId,
  voice,
}: UserMenuProps): MenuViewProps {
  const viewerId = useAuthStore((s) => s.user?.id) ?? '';
  const displayName = useDisplayName(userId, serverId);
  const relationship = useFriendStore((s) => s.getRelationship(userId));
  const isBlocked = useBlockStore((s) => s.isBlocked(userId));
  const devMode = useDeveloperMode((s) => s.enabled);
  const ownerId = useServerStore((s) =>
    serverId ? s.servers[serverId]?.ownerId : undefined,
  );
  const members = useMemberStore((s) =>
    serverId ? (s.byServer[serverId] ?? EMPTY) : EMPTY,
  );
  const roles = useRoleStore((s) =>
    serverId ? (s.byServer[serverId] ?? EMPTY) : EMPTY,
  );
  // Roles toggled here but not yet confirmed by the gateway.
  const [pending, setPending] = useState<Map<string, boolean>>(new Map());

  const viewer = members.find((m) => m.userId === viewerId);
  const target = members.find((m) => m.userId === userId);

  // The gateway's member update is the confirmation: drop each toggle it
  // confirms, and keep the ones still in flight so the next toggle sends them.
  const targetRoleIds = target?.roleIds;
  useEffect(() => {
    if (!targetRoleIds) return;
    setPending((p) => {
      if (!p.size) return p;
      const has = new Set(targetRoleIds);
      const left = new Map([...p].filter(([id, on]) => has.has(id) !== on));
      return left.size === p.size ? p : left;
    });
  }, [targetRoleIds]);

  const server = useMemo(() => {
    if (!serverId || !viewer || !target) return undefined;
    const facts = userServerFacts({
      serverId,
      ownerId,
      viewerId,
      viewerRoleIds: viewer.roleIds,
      targetId: userId,
      targetRoleIds: target.roleIds,
      targetTimedOutUntil: target.timedOutUntil
        ? Number(target.timedOutUntil.seconds) * 1000
        : undefined,
      roles: roles.map((r) => ({
        id: r.id,
        name: r.name,
        permissions: r.permissions,
        position: r.position,
        color: r.color ? roleColorHex(r.color) : undefined,
      })),
    });
    if (facts.roles) {
      facts.roles = facts.roles.map((r) =>
        pending.has(r.id) ? { ...r, checked: pending.get(r.id) === true } : r,
      );
    }
    return facts;
  }, [serverId, ownerId, viewerId, viewer, target, userId, roles, pending]);

  const locallyMuted = useAudioSettingsStore((s) => !!s.locallyMuted[userId]);
  const watchStream = useWatchStream(
    voice?.channelId ?? '',
    voice?.channelName ?? voice?.channelId ?? '',
  );

  const entries = [
    ...userMenu({
      isSelf: userId === viewerId,
      relationship,
      isBlocked,
      server,
      devMode,
    }),
    ...(voice
      ? voiceEntries({
          isSelf: userId === viewerId,
          streaming: voice.streaming,
          locallyMuted,
        })
      : []),
  ];

  function toggleRole(roleId: string, checked: boolean) {
    if (!serverId) return;
    const current = useMemberStore
      .getState()
      .byServer[serverId]?.find((m) => m.userId === userId);
    if (!current) return;
    const next = new Set(current.roleIds);
    next.delete(serverId); // @everyone is implicit; never sent
    for (const [id, on] of pending) on ? next.add(id) : next.delete(id);
    checked ? next.add(roleId) : next.delete(roleId);
    setPending((p) => new Map(p).set(roleId, checked));
    setMemberRoles(serverId, userId, [...next]).catch(() => {
      // Refused: the checkbox goes back to what the server has, and says so.
      setPending((p) => {
        const m = new Map(p);
        m.delete(roleId);
        return m;
      });
      const name =
        useRoleStore.getState().byServer[serverId]?.find((r) => r.id === roleId)
          ?.name ?? 'the role';
      useToastStore
        .getState()
        .addToast(
          checked ? `Couldn't add ${name}.` : `Couldn't remove ${name}.`,
          'error',
        );
    });
  }

  function select(id: string) {
    const seconds = timeoutSeconds(id);
    if (seconds !== null && serverId) {
      void timeoutMember(
        serverId,
        userId,
        new Date(Date.now() + seconds * 1000),
      ).catch(() => {});
      return;
    }
    switch (id) {
      case 'watch-stream':
        return void watchStream(userId).catch(() => {});
      case 'profile':
        return openProfilePane(userId, { serverId });
      case 'message':
        return openDM(userId);
      case 'friend-add':
        return void sendFriendRequest({ userId })
          .then(refreshFriends)
          .catch(() => {});
      case 'friend-cancel':
        return void cancelFriendRequest(userId)
          .then(refreshFriends)
          .catch(() => {});
      case 'friend-accept':
        return void acceptFriendRequest(userId)
          .then(refreshFriends)
          .catch(() => {});
      case 'friend-decline':
        return void declineFriendRequest(userId)
          .then(refreshFriends)
          .catch(() => {});
      case 'friend-remove':
        return void removeFriend(userId)
          .then(refreshFriends)
          .catch(() => {});
      case 'block':
        return void blockUser(userId).catch(() => {});
      case 'unblock':
        return void unblockUser(userId).catch(() => {});
      case 'copy-id':
        return copyText(userId);
      case 'timeout-remove':
        if (serverId) void removeTimeout(serverId, userId).catch(() => {});
        return;
      case 'report':
        return openMenuDialog((close) => (
          <ReportModal open onClose={close} target={{ kind: 'user', userId }} />
        ));
    }
    if (!serverId) return;
    switch (id) {
      case 'nickname':
        return openMenuDialog((close) => (
          <NicknameDialog
            serverId={serverId}
            userId={userId}
            displayName={displayName}
            current={target?.nickname ?? ''}
            isSelf={userId === viewerId}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
      case 'kick':
        return openMenuDialog((close) => (
          <KickMemberDialog
            serverId={serverId}
            userId={userId}
            displayName={displayName}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
      case 'ban':
        return openMenuDialog((close) => (
          <BanMemberDialog
            serverId={serverId}
            userId={userId}
            displayName={displayName}
            open
            onOpenChange={(o) => !o && close()}
          />
        ));
    }
  }

  return {
    entries,
    title: displayName,
    onSelect: select,
    onCheckedChange: (id, checked) => {
      if (id.startsWith('role:')) toggleRole(id.slice(5), checked);
      if (id === 'voice-mute')
        useAudioSettingsStore.getState().setLocallyMuted(userId, checked);
    },
    renderCustom: (id) =>
      id === 'voice-volume' ? (
        <VoiceVolume userId={userId} displayName={displayName} />
      ) : null,
  };
}

/** This device's volume for one person, 0–200%. */
function VoiceVolume({
  userId,
  displayName,
}: {
  userId: string;
  displayName: string;
}) {
  const volume = useAudioSettingsStore((s) => s.perUserVolumes[userId] ?? 1);
  const percent = Math.round(volume * 100);
  return (
    <div className="px-3 py-1.5">
      <div className="flex items-center justify-between text-xs text-text-muted">
        <span>User Volume</span>
        <span className="tabular-nums">{percent}%</span>
      </div>
      <input
        type="range"
        min={0}
        max={200}
        step={1}
        value={percent}
        onChange={(e) =>
          useAudioSettingsStore
            .getState()
            .setPerUserVolume(userId, Number(e.target.value) / 100)
        }
        // Arrow keys move the slider, not the menu's highlight.
        onKeyDown={(e) => e.stopPropagation()}
        className="mt-1 w-full accent-accent"
        aria-label={`Volume for ${displayName}`}
      />
    </div>
  );
}
