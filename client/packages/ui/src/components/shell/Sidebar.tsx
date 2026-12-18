import { useDraggable } from '@dnd-kit/core';
import { useIsSpeaking, useMaybeRoomContext } from '@livekit/components-react';
import type { DMChannel, PaneContent } from '@meza/core';
import {
  ChannelType,
  createChannelGroup,
  getBulkPresence,
  getDMDisplayName,
  hasPermission,
  isGroupDM,
  isSelfDM,
  listChannelGroups,
  listChannels,
  listDMChannels,
  listFriendRequests,
  listFriends,
  listMembers,
  listMessageRequests,
  listServers,
  Permissions,
  resolveIconUrl,
  resolveMediaUrl,
  soundManager,
  useAudioSettingsStore,
  useAuthStore,
  useChannelGroupStore,
  useChannelStore,
  useDMStore,
  useFederationStore,
  useFriendStore,
  useGatewayStore,
  useInviteStore,
  useMemberStore,
  useNotificationSettingsStore,
  useRoleStore,
  useServerStore,
  useUsersStore,
  useVoiceParticipantsStore,
  useVoiceStore,
} from '@meza/core';
import {
  ArrowRightIcon,
  BellSimpleIcon,
  BellSimpleSlashIcon,
  EarSlashIcon,
  EnvelopeSimpleIcon,
  GearIcon,
  HashIcon,
  type Icon,
  IconContext,
  LinkBreakIcon,
  LockSimpleIcon,
  MicrophoneIcon,
  MicrophoneSlashIcon,
  MonitorIcon,
  PlusIcon,
  ScrollIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  UserPlusIcon,
  UsersIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react';
import { ParticipantEvent } from 'livekit-client';
import {
  type ComponentPropsWithoutRef,
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useDisplayName } from '../../hooks/useDisplayName.ts';
import { useLocalSpeaking } from '../../hooks/useLocalSpeaking.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { useVoiceChannelParticipants } from '../../hooks/useVoiceChannelParticipants.ts';
import { useVoiceConnection } from '../../hooks/useVoiceConnection.ts';
import { MenuDialogHost } from '../../menus/menuDialogs.tsx';
import { ObjectMenu } from '../../menus/ObjectMenu.tsx';
import { useNavigationStore } from '../../stores/navigation.ts';
import {
  openCategorySettingsPane,
  openChannelSettingsPane,
  openProfilePane,
  useTilingStore,
} from '../../stores/tiling.ts';
import { UserMenu } from '../chat/UserMenu.tsx';
import { CreateGroupDMDialog } from '../dm/CreateGroupDMDialog.tsx';
import { NotificationSheet } from '../notifications/NotificationSheet.tsx';
import { ServerNotificationsDialog } from '../notifications/ServerNotificationsDialog.tsx';
import {
  type SheetTarget,
  useNotifyUi,
  useOwnMuted,
  useServerBellOff,
  useVisibleUnread,
  useVisibleUnreadSum,
} from '../notifications/state.ts';
import { Avatar } from '../shared/Avatar.tsx';
import { BAR_BUTTON, BAR_ICON_SIZE } from '../shared/barButton.ts';
import { MezaIcon } from '../shared/MezaIcon.tsx';
import { PresenceDot } from '../shared/PresenceDot.tsx';
import { MobileVoiceBar } from '../voice/MobileVoiceBar.tsx';
import {
  StreamPreviewTrackProvider,
  StreamPreviewTrigger,
} from '../voice/StreamPreviewHoverCard.tsx';
import { VoiceConnectionBar } from '../voice/VoiceConnectionBar.tsx';
import {
  ChannelDropLine,
  ChannelReorderProvider,
  useCategoryDropSlot,
  useChannelDropSlot,
  useChannelReorder,
  useHoldOpensSheet,
  useKeepFocusAfterMove,
} from './ChannelReorder.tsx';
import { CreateChannelDialog } from './CreateChannelDialog.tsx';
import { CreateServerDialog } from './CreateServerDialog.tsx';
import { InviteDialog } from './InviteDialog.tsx';
import { JoinServerDialog } from './JoinServerDialog.tsx';
import {
  CategoryMenu,
  ChannelMenu,
  DmMenu,
  ServerMenu,
} from './SidebarMenus.tsx';
import { StatusPicker } from './StatusPicker.tsx';
import {
  CornerBadge,
  CountBadge,
  FOCUS_INSET,
  HoverReveal,
  MUTED,
  PARTICIPANT_ROW,
  ROW,
  ROW_ICON_SIZE,
  RowIcon,
  RowIndicator,
  rowState,
  SectionHeader,
  SidebarIconButton,
  SPEAKING_RING,
  TRAILING_ICON_SIZE,
  Trailing,
} from './sidebarPrimitives.tsx';

const EMPTY_CHANNELS: {
  id: string;
  name: string;
  type: ChannelType;
  isPrivate: boolean;
  channelGroupId?: string;
  voiceTextChannelId?: string;
}[] = [];

const SIDEBAR_ICONS = { weight: 'regular' } as const;

const EMPTY_GROUPS: { id: string; name: string; position: number }[] = [];
const EMPTY_ARR: readonly never[] = [];

export function Sidebar({ style }: { style?: React.CSSProperties }) {
  const isMobile = useMobile();
  const servers = useServerStore((s) => s.servers);
  const serversLoaded = useServerStore((s) => s.loaded);
  const selectedServerId = useNavigationStore((s) => s.selectedServerId);
  // Whether this server's channels have arrived at least once. Refetches
  // keep showing the list already in the store rather than a placeholder.
  const channelsLoaded = useChannelStore(
    (s) => !!selectedServerId && selectedServerId in s.byServer,
  );
  const isFederatedServer = useFederationStore(
    (s) => !!(selectedServerId && s.serverIndex[selectedServerId]),
  );
  const showDMs = useNavigationStore((s) => s.showDMs);
  const selectServer = useNavigationStore((s) => s.selectServer);
  const selectDMs = useNavigationStore((s) => s.selectDMs);

  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const reconnectCount = useGatewayStore((s) => s.reconnectCount);
  const serverError = useServerStore((s) => s.error);
  const channelError = useChannelStore((s) => s.error);
  const dmChannels = useDMStore((s) => s.dmChannels);
  const dmLoaded = useDMStore((s) => s.loaded);
  const dmError = useDMStore((s) => s.error);
  const pendingRequestCount = useDMStore((s) => s.messageRequests.length);
  const friendRequestCount = useFriendStore((s) => s.incomingRequests.length);
  const dmChannelIds = useMemo(
    () => dmChannels.map((dm) => dm.channel?.id ?? ''),
    [dmChannels],
  );
  const dmUnreadCount = useVisibleUnreadSum(dmChannelIds);
  const totalDMNotifications =
    dmUnreadCount + pendingRequestCount + friendRequestCount;
  const sidebarFocusedPaneId = useTilingStore((s) => s.focusedPaneId);
  const sidebarSetPaneContent = useTilingStore((s) => s.setPaneContent);

  const pendingInvite = useInviteStore((s) => s.pendingCode);
  const pendingHost = useInviteStore((s) => s.pendingHost);

  // Poll voice channel participants for the selected server
  useVoiceChannelParticipants(selectedServerId, isAuthenticated);

  const [createOpen, setCreateOpen] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);

  // Auto-open JoinServerDialog when a pending invite code exists.
  // Skip when pendingHost is set — deep link invites are handled by DeepLinkInviteOverlay.
  useEffect(() => {
    if (pendingInvite && !pendingHost) {
      setJoinOpen(true);
    }
  }, [pendingInvite, pendingHost]);

  // Fetch servers on mount (and on reconnect)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectCount is an intentional trigger to re-fetch after gateway reconnect
  useEffect(() => {
    if (!isAuthenticated) return;
    listServers().catch(() => {});
  }, [isAuthenticated, reconnectCount]);

  // Auto-select first server if none selected (and not in DM mode)
  const serverList = useMemo(() => Object.values(servers), [servers]);

  // Navigate focused pane to the first text channel of a server
  const pendingServerNavRef = useRef<string | null>(null);
  const navigateToDefaultChannel = useCallback((serverId: string) => {
    // If onboarding/rules not yet completed, show onboarding instead of channel.
    // Only redirect when member data is loaded — if `me` is undefined we fall
    // through to normal channel navigation (the sidebar's rulesBlocked guard
    // will catch it reactively once members load).
    const srv = useServerStore.getState().servers[serverId];
    if (srv?.onboardingEnabled || srv?.rulesRequired) {
      const userId = useAuthStore.getState().user?.id;
      const members = useMemberStore.getState().byServer[serverId] ?? [];
      const me = members.find((m) => m.userId === userId);
      if (me) {
        const needsOnboarding =
          (srv.onboardingEnabled && !me.onboardingCompletedAt) ||
          (srv.rulesRequired && !me.rulesAcknowledgedAt);
        if (needsOnboarding) {
          const { focusedPaneId, setPaneContent } = useTilingStore.getState();
          setPaneContent(focusedPaneId, {
            type: 'serverOnboarding',
            serverId,
          });
          pendingServerNavRef.current = null;
          return;
        }
      }
    }

    const serverChannels = useChannelStore.getState().byServer[serverId];
    if (serverChannels?.length) {
      const first =
        serverChannels.find((ch) => ch.type !== ChannelType.VOICE) ??
        serverChannels[0];
      if (first) {
        const { focusedPaneId, setPaneContent } = useTilingStore.getState();
        setPaneContent(focusedPaneId, {
          type: 'channel',
          channelId: first.id,
        });
        pendingServerNavRef.current = null;
        return;
      }
    }
    // Channels not loaded yet — mark pending so the effect handles it
    pendingServerNavRef.current = serverId;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: isMobile is stable and intentionally excluded to avoid re-triggering
  useEffect(() => {
    const first = serverList[0];
    if (!selectedServerId && !showDMs && first) {
      selectServer(first.id);
      if (!isMobile) navigateToDefaultChannel(first.id);
    }
  }, [
    selectedServerId,
    showDMs,
    serverList,
    selectServer,
    navigateToDefaultChannel,
  ]);

  // Always fetch DM channels and message requests so the unread badge on
  // the DM icon works even when the user is viewing a server.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectCount is an intentional trigger to re-fetch after gateway reconnect
  useEffect(() => {
    if (!isAuthenticated) return;
    listDMChannels().catch(() => {});
    listMessageRequests().catch(() => {});
    listFriendRequests().catch(() => {});
  }, [isAuthenticated, reconnectCount]);

  // Fetch friends list when entering DM mode (and on reconnect)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectCount is an intentional trigger to re-fetch after gateway reconnect
  useEffect(() => {
    if (!isAuthenticated || !showDMs) return;
    // Friend events keep the list current; a reconnect clears the cache.
    listFriends({ maxAgeMs: 60_000 }).catch(() => {});
  }, [showDMs, isAuthenticated, reconnectCount]);

  // Fetch channels and channel groups when selected server changes (and on reconnect)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectCount is an intentional trigger to re-fetch after gateway reconnect
  useEffect(() => {
    if (!isAuthenticated) return;
    if (selectedServerId) {
      // Skip for federated servers — data comes from spoke gateway events
      if (isFederatedServer) return;
      listChannels(selectedServerId).catch(() => {});
      listChannelGroups(selectedServerId).catch(() => {});
    }
  }, [selectedServerId, isAuthenticated, reconnectCount]);

  // Fetch presence for server members (and on reconnect)
  const presenceIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectCount is an intentional trigger to re-fetch after gateway reconnect
  useEffect(() => {
    if (!isAuthenticated || !selectedServerId) return;
    // Skip for federated servers — data comes from spoke gateway events
    if (useFederationStore.getState().serverIndex[selectedServerId]) return;

    // On a server switch a recent member list is reused; the poll refetches.
    const fetchPresence = (maxAgeMs = 0) => {
      listMembers(selectedServerId, { limit: 200, maxAgeMs })
        .then((members) => {
          const userIds = members.map((m) => m.userId);
          if (userIds.length > 0) getBulkPresence(userIds).catch(() => {});
        })
        .catch(() => {});
    };

    fetchPresence(30_000);
    presenceIntervalRef.current = setInterval(() => fetchPresence(), 60_000);
    return () => {
      if (presenceIntervalRef.current)
        clearInterval(presenceIntervalRef.current);
    };
  }, [selectedServerId, isAuthenticated, reconnectCount]);

  const channels = useChannelStore((s) =>
    selectedServerId
      ? (s.byServer[selectedServerId] ?? EMPTY_CHANNELS)
      : EMPTY_CHANNELS,
  );

  // Fulfill pending server navigation once channels load
  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingServerNavRef is a stable ref
  useEffect(() => {
    if (
      pendingServerNavRef.current &&
      pendingServerNavRef.current === selectedServerId &&
      channels.length > 0
    ) {
      navigateToDefaultChannel(pendingServerNavRef.current);
    }
  }, [selectedServerId, channels]);

  const channelGroups = useChannelGroupStore((s) =>
    selectedServerId
      ? (s.byServer[selectedServerId] ?? EMPTY_GROUPS)
      : EMPTY_GROUPS,
  );

  // Single-pass channel grouping + text/voice split for stable references
  const { ungroupedText, ungroupedVoice, groupedChannels } = useMemo(() => {
    // Build set of companion text channel IDs to exclude from the sidebar.
    // Companions are discovered via the voice channel's voiceTextChannelId field.
    const companionIds = new Set<string>();
    for (const ch of channels) {
      if (ch.voiceTextChannelId) {
        companionIds.add(ch.voiceTextChannelId);
      }
    }

    const grouped = new Map<string, typeof channels>();
    const text: typeof channels = [];
    const voice: typeof channels = [];
    for (const ch of channels) {
      if (companionIds.has(ch.id)) continue; // Hide companion text channels
      if (ch.channelGroupId) {
        let list = grouped.get(ch.channelGroupId);
        if (!list) {
          list = [];
          grouped.set(ch.channelGroupId, list);
        }
        list.push(ch);
      } else if (ch.type === ChannelType.VOICE) {
        voice.push(ch);
      } else {
        text.push(ch);
      }
    }
    return {
      ungroupedText: text,
      ungroupedVoice: voice,
      groupedChannels: grouped,
    };
  }, [channels]);

  // The create-channel dialog, open with its starting category and type.
  const [createChannel, setCreateChannel] = useState<{
    groupId?: string;
    type?: ChannelType;
  } | null>(null);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [createGroupDMOpen, setCreateGroupDMOpen] = useState(false);

  const focusedPaneId = sidebarFocusedPaneId;
  const setPaneContent = sidebarSetPaneContent;

  // Check if current user is blocked by rules requirement
  const currentUserId = useAuthStore((s) => s.user?.id);
  const selectedServer = selectedServerId
    ? servers[selectedServerId]
    : undefined;
  const currentMember = useMemberStore((s) => {
    if (!selectedServerId || !currentUserId) return undefined;
    return s.byServer[selectedServerId]?.find(
      (m) => m.userId === currentUserId,
    );
  });
  // Show sync divergence indicators for users who can manage permissions.
  // Server owners always see them; for others, check ManageRoles permission.
  const serverRoles = useRoleStore((s) =>
    selectedServerId ? s.byServer[selectedServerId] : undefined,
  );
  const showSyncIndicators = useMemo(() => {
    if (!selectedServerId || !currentUserId) return false;
    if (selectedServer?.ownerId === currentUserId) return true;
    const member = currentMember;
    if (!member) return false;
    const roles = serverRoles ?? [];
    for (const role of roles) {
      if (
        member.roleIds.includes(role.id) &&
        (role.permissions & Permissions.MANAGE_ROLES) !== 0n
      ) {
        return true;
      }
    }
    return false;
  }, [
    selectedServerId,
    currentUserId,
    selectedServer?.ownerId,
    currentMember,
    serverRoles,
  ]);

  // Moving channels between and within categories needs ManageChannels (the
  // server also wants ManageRoles to take a synced channel out of its
  // category). Federated servers' channels are managed on their origin.
  const canMoveChannels = useMemo(() => {
    if (!selectedServerId || !currentUserId || isFederatedServer) return false;
    if (selectedServer?.ownerId === currentUserId) return true;
    if (!currentMember) return false;
    let combined = 0n;
    for (const role of serverRoles ?? []) {
      if (currentMember.roleIds.includes(role.id)) combined |= role.permissions;
    }
    return hasPermission(combined, Permissions.MANAGE_CHANNELS);
  }, [
    selectedServerId,
    currentUserId,
    isFederatedServer,
    selectedServer?.ownerId,
    currentMember,
    serverRoles,
  ]);

  // Block until we have member data confirming rules were acknowledged.
  // When currentMember is undefined (not loaded yet), stay blocked to
  // prevent a flash of channel content before the member record arrives.
  const rulesBlocked =
    !!selectedServer?.rulesRequired && !currentMember?.rulesAcknowledgedAt;

  return (
    <aside
      className="flex h-full flex-shrink-0 flex-col bg-bg-overlay"
      style={style}
    >
      <ServerNotificationsDialog />
      <NotificationSheet />
      <MenuDialogHost />
      {/* Two-column layout: server icons | channel list. One icon weight
          throughout: regular (the app's fill turns # and + into solid boxes). */}
      <IconContext.Provider value={SIDEBAR_ICONS}>
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* Server list. The divider is an inset shadow, not a border, so
              the tiles centre on whole pixels in the full 64px (80px) width. */}
          <nav
            className="flex w-20 md:w-16 flex-shrink-0 flex-col items-center gap-2.5 md:gap-2 overflow-y-auto py-3 shadow-[inset_-1px_0_0_color-mix(in_oklab,var(--color-border)_40%,transparent)]"
            aria-label="Servers"
          >
            <RailItem selected={showDMs}>
              <button
                type="button"
                className={`${RAIL_TILE} ${showDMs ? RAIL_SELECTED : RAIL_IDLE}`}
                aria-label="Direct Messages"
                aria-current={showDMs ? 'page' : undefined}
                title="Direct Messages"
                onClick={() => {
                  selectDMs();
                  if (!isMobile) {
                    const {
                      focusedPaneId: fpId,
                      panes,
                      setPaneContent: setPC,
                    } = useTilingStore.getState();
                    const current = panes[fpId];
                    const isDMRelated =
                      current?.type === 'dm' ||
                      current?.type === 'dmsHome' ||
                      current?.type === 'friends' ||
                      current?.type === 'messageRequests';
                    if (!isDMRelated) {
                      setPC(fpId, { type: 'dmsHome' });
                    }
                  }
                }}
              >
                <MezaIcon className="size-7 md:size-6" />
              </button>
              {totalDMNotifications > 0 && !showDMs && (
                <span
                  role="img"
                  aria-label={`${totalDMNotifications} unread`}
                  className="pointer-events-none absolute -bottom-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-bold leading-none text-black ring-2 ring-bg-overlay"
                >
                  {totalDMNotifications > 9 ? '9+' : totalDMNotifications}
                </span>
              )}
            </RailItem>

            <div className="h-2" />

            {!serversLoaded && !serverError ? (
              <div className="text-sm text-text-subtle">Loading…</div>
            ) : null}
            {serverError && (
              <div className="text-sm text-error">
                {serverError}{' '}
                <button
                  type="button"
                  className="underline"
                  onClick={() => {
                    useServerStore.getState().setError(null);
                    listServers().catch(() => {});
                  }}
                >
                  Retry
                </button>
              </div>
            )}
            {serverList.map((server) => (
              <ServerIcon
                key={server.id}
                serverId={server.id}
                serverName={server.name}
                iconUrl={server.iconUrl}
                isSelected={server.id === selectedServerId}
                onSelect={() => {
                  selectServer(server.id);
                  if (!isMobile) navigateToDefaultChannel(server.id);
                }}
              />
            ))}

            {/* Create & Join server buttons */}
            <RailItem>
              <button
                type="button"
                onClick={() => {
                  const { focusedPaneId, setPaneContent } =
                    useTilingStore.getState();
                  setPaneContent(focusedPaneId, { type: 'createServer' });
                }}
                className={`${RAIL_TILE} ${RAIL_DASHED}`}
                aria-label="Create server"
                title="Create a server"
              >
                <PlusIcon size={RAIL_GLYPH} aria-hidden="true" />
              </button>
            </RailItem>
            <RailItem>
              <button
                type="button"
                onClick={() => setJoinOpen(true)}
                className={`${RAIL_TILE} ${RAIL_DASHED}`}
                aria-label="Join server"
                title="Join a server"
              >
                <ArrowRightIcon size={RAIL_GLYPH} aria-hidden="true" />
              </button>
            </RailItem>
          </nav>

          {/* Channel / DM list */}
          <nav
            className="flex flex-1 min-w-0 flex-col gap-1 md:gap-0.5 overflow-y-auto pl-2 pr-2 md:pl-1.5 md:pr-1.5 py-3"
            data-sidebar-scroll
            aria-label={showDMs ? 'Direct Messages' : 'Channels'}
          >
            {showDMs ? (
              <>
                <SectionHeader
                  label="Direct Messages"
                  onToggle={() => {
                    if (sidebarFocusedPaneId) {
                      sidebarSetPaneContent(sidebarFocusedPaneId, {
                        type: 'dmsHome',
                      });
                    }
                  }}
                  actions={
                    <SidebarIconButton
                      icon={PlusIcon}
                      label="Create Group DM"
                      onClick={() => setCreateGroupDMOpen(true)}
                    />
                  }
                />

                <DMListLink icon={UsersIcon} label="Friends" page="friends">
                  {friendRequestCount > 0 && (
                    <CountBadge
                      count={friendRequestCount}
                      label={`${friendRequestCount} friend requests`}
                    />
                  )}
                </DMListLink>

                {pendingRequestCount > 0 && (
                  <DMListLink
                    icon={EnvelopeSimpleIcon}
                    label="Requests"
                    page="messageRequests"
                  >
                    <CountBadge
                      count={pendingRequestCount}
                      tone="danger"
                      label={`${pendingRequestCount} message requests`}
                    />
                  </DMListLink>
                )}

                {!dmLoaded && !dmError ? (
                  <div className="px-2 py-1 text-sm text-text-subtle">
                    Loading…
                  </div>
                ) : dmChannels.length === 0 ? (
                  <div className="px-2 py-1 text-sm text-text-subtle">
                    No conversations yet
                  </div>
                ) : null}
                {dmError && (
                  <div className="px-2 py-1 text-sm text-error">
                    {dmError}{' '}
                    <button
                      type="button"
                      className="underline"
                      onClick={() => {
                        useDMStore.getState().setError(null);
                        listDMChannels().catch(() => {});
                      }}
                    >
                      Retry
                    </button>
                  </div>
                )}

                {dmChannels.map((dm) => (
                  <SidebarDMItem key={dm.channel?.id} dm={dm} />
                ))}
              </>
            ) : (
              <>
                {/* Server banner + header with hover tray */}
                {selectedServerId &&
                  servers[selectedServerId] &&
                  (() => {
                    const srv = servers[selectedServerId];
                    const bannerSrc = srv.bannerUrl
                      ? resolveIconUrl(srv.bannerUrl)
                      : undefined;
                    const onBanner = !!bannerSrc;

                    const actionButtons = (
                      <div className="flex items-center gap-1">
                        <SidebarIconButton
                          icon={UserPlusIcon}
                          label="Invite people"
                          size="header"
                          onImage={onBanner}
                          onClick={() => setInviteOpen(true)}
                        />
                        {!isFederatedServer && (
                          <ServerBellButton
                            serverId={selectedServerId}
                            onImage={onBanner}
                          />
                        )}
                        <SidebarIconButton
                          icon={GearIcon}
                          label="Server settings"
                          size="header"
                          onImage={onBanner}
                          onClick={() =>
                            setPaneContent(focusedPaneId, {
                              type: 'serverSettings',
                              serverId: selectedServerId,
                            })
                          }
                        />
                      </div>
                    );

                    return (
                      <div>
                        {bannerSrc ? (
                          <div className="relative w-full h-[120px] overflow-hidden rounded-t-md -mt-1">
                            <img
                              src={bannerSrc}
                              alt=""
                              className="h-full w-full object-cover"
                            />
                            <div className="absolute inset-x-0 top-0 bg-gradient-to-b from-black/90 via-black/60 to-transparent">
                              <div className="flex h-11 items-center gap-1 px-2">
                                <h2 className="min-w-0 flex-1 text-base font-semibold text-white truncate drop-shadow-sm">
                                  {srv.name}
                                </h2>
                                {actionButtons}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="flex h-11 items-center gap-1 px-2">
                            <h2 className="min-w-0 flex-1 text-base font-semibold text-text truncate">
                              {srv.name}
                            </h2>
                            {actionButtons}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                {rulesBlocked ? (
                  <div className="flex flex-1 flex-col items-center justify-center px-4 py-8 text-center">
                    <div className="mb-3">
                      <ScrollIcon
                        size={24}
                        className="text-text-subtle"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mb-1 text-sm font-medium text-text">
                      Rules acknowledgement required
                    </p>
                    <p className="mb-4 text-xs text-text-muted">
                      You need to read and accept the server rules before you
                      can access channels.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        if (!selectedServerId) return;
                        setPaneContent(focusedPaneId, {
                          type: 'serverOnboarding',
                          serverId: selectedServerId,
                        });
                      }}
                      className="rounded-md bg-accent px-4 py-1.5 text-sm font-medium text-black hover:bg-accent-hover"
                    >
                      Read the rules
                    </button>
                  </div>
                ) : (
                  <>
                    {!channelsLoaded && !channelError ? (
                      <div className="px-2 py-1 text-sm text-text-subtle">
                        Loading…
                      </div>
                    ) : channels.length === 0 && selectedServerId ? (
                      <div className="px-2 py-1 text-sm text-text-subtle">
                        No channels
                      </div>
                    ) : null}
                    {channelError && (
                      <div className="px-2 py-1 text-sm text-error">
                        {channelError}{' '}
                        <button
                          type="button"
                          className="underline"
                          onClick={() => {
                            useChannelStore.getState().setError(null);
                            if (selectedServerId)
                              listChannels(selectedServerId).catch(() => {});
                          }}
                        >
                          Retry
                        </button>
                      </div>
                    )}

                    <ChannelReorderProvider
                      serverId={selectedServerId}
                      enabled={canMoveChannels}
                    >
                      <UngroupedSection
                        slotId="text"
                        label="Text"
                        createLabel="Create text channel"
                        onCreate={
                          selectedServerId
                            ? () => setCreateChannel({ type: ChannelType.TEXT })
                            : undefined
                        }
                      >
                        {ungroupedText.map((channel) => (
                          <SidebarChannelItem
                            key={channel.id}
                            channelId={channel.id}
                            channelName={channel.name}
                            channelType={channel.type}
                            isPrivate={channel.isPrivate}
                            serverId={selectedServerId ?? undefined}
                          />
                        ))}
                      </UngroupedSection>

                      {ungroupedVoice.length > 0 && (
                        <UngroupedSection
                          slotId="voice"
                          label="Voice"
                          className="mt-4"
                          createLabel="Create voice channel"
                          onCreate={
                            selectedServerId
                              ? () =>
                                  setCreateChannel({ type: ChannelType.VOICE })
                              : undefined
                          }
                        >
                          {ungroupedVoice.map((channel) => (
                            <SidebarChannelItem
                              key={channel.id}
                              channelId={channel.id}
                              channelName={channel.name}
                              channelType={channel.type}
                              isPrivate={channel.isPrivate}
                              serverId={selectedServerId ?? undefined}
                              voiceTextChannelId={channel.voiceTextChannelId}
                            />
                          ))}
                        </UngroupedSection>
                      )}

                      {/* Grouped channels */}
                      {channelGroups.map((group) => (
                        <SidebarChannelGroup
                          key={group.id}
                          groupId={group.id}
                          groupName={group.name}
                          channels={groupedChannels.get(group.id) ?? []}
                          serverId={selectedServerId ?? undefined}
                          onCreateChannel={() =>
                            setCreateChannel({ groupId: group.id })
                          }
                          onEditSettings={
                            showSyncIndicators && selectedServerId
                              ? () =>
                                  openCategorySettingsPane(
                                    selectedServerId,
                                    group.id,
                                  )
                              : undefined
                          }
                          showSyncIndicators={showSyncIndicators}
                        />
                      ))}
                    </ChannelReorderProvider>

                    {/* Create category — pinned to bottom */}
                    {selectedServerId && (
                      <div className="mt-auto pt-4">
                        {creatingGroup ? (
                          <CreateGroupInlineForm
                            serverId={selectedServerId}
                            onDone={() => setCreatingGroup(false)}
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => setCreatingGroup(true)}
                            className={`flex h-hit max-md:h-hit-touch w-full items-center justify-center gap-1.5 rounded-md text-sm text-text-subtle transition-colors hover:bg-bg-surface hover:text-text ${FOCUS_INSET}`}
                            aria-label="Create category"
                          >
                            <PlusIcon
                              size={TRAILING_ICON_SIZE}
                              aria-hidden="true"
                            />
                            <span>New Category</span>
                          </button>
                        )}
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </nav>
        </div>
      </IconContext.Provider>

      {/* Voice connection bar (visible when connected) */}
      {isMobile ? <MobileVoiceBar /> : <VoiceConnectionBar />}

      {/* Settings footer */}
      <SidebarFooter />

      {/* Dialogs */}
      <CreateServerDialog open={createOpen} onOpenChange={setCreateOpen} />
      <JoinServerDialog
        open={joinOpen}
        onOpenChange={setJoinOpen}
        initialCode={pendingInvite ?? undefined}
      />
      {selectedServerId && (
        <InviteDialog
          open={inviteOpen}
          onOpenChange={setInviteOpen}
          serverId={selectedServerId}
        />
      )}
      {selectedServerId && createChannel && (
        <CreateChannelDialog
          serverId={selectedServerId}
          open
          onOpenChange={(open) => {
            if (!open) setCreateChannel(null);
          }}
          channelGroupId={createChannel.groupId}
          defaultType={createChannel.type}
        />
      )}
      <CreateGroupDMDialog
        open={createGroupDMOpen}
        onOpenChange={setCreateGroupDMOpen}
      />
    </aside>
  );
}

function SidebarFooter() {
  const user = useAuthStore((s) => s.user);
  const setOverlay = useTilingStore((s) => s.setOverlay);
  const voiceStatus = useVoiceStore((s) => s.status);
  const localSpeaking = useLocalSpeaking();
  const isSpeaking = voiceStatus === 'connected' && localSpeaking;
  const room = useMaybeRoomContext();
  const isVoiceConnected = voiceStatus === 'connected' && !!room;
  const [micEnabled, setMicEnabled] = useState(true);

  useEffect(() => {
    if (!room) {
      setMicEnabled(true);
      return;
    }
    const lp = room.localParticipant;
    const update = () => setMicEnabled(lp.isMicrophoneEnabled);
    update();
    lp.on(ParticipantEvent.TrackMuted, update);
    lp.on(ParticipantEvent.TrackUnmuted, update);
    lp.on(ParticipantEvent.LocalTrackPublished, update);
    return () => {
      lp.off(ParticipantEvent.TrackMuted, update);
      lp.off(ParticipantEvent.TrackUnmuted, update);
      lp.off(ParticipantEvent.LocalTrackPublished, update);
    };
  }, [room]);

  // In a call (reconnecting included) the mic state is real, even while the
  // button is disabled; out of one there is no mic to be muted.
  const inCall =
    (voiceStatus === 'connected' || voiceStatus === 'reconnecting') && !!room;
  const micOff = inCall && !micEnabled;
  const micLabel = !inCall
    ? 'Mute (not in voice)'
    : micEnabled
      ? 'Mute'
      : 'Unmute';

  return (
    // md:mb-[15px] puts the bottom edge level with the composer's beside it:
    // ContentArea p-1.5 (6px) + pane border (1px) + composer pb-2 (8px).
    <div className="flex-shrink-0 mx-1.5 mt-1 mb-4 md:mb-[15px] h-bar max-md:h-bar-touch rounded-lg border border-border/50 bg-bg-surface px-1.5">
      <div className="flex h-full items-center gap-1">
        <button
          type="button"
          className="flex h-hit max-md:h-hit-touch flex-1 min-w-0 items-center gap-2 rounded-md px-1.5 bg-(--row-bg) [--row-bg:var(--color-bg-surface)] hover:[--row-bg:var(--color-bg-elevated)] transition-colors"
          onClick={() => user?.id && openProfilePane(user.id)}
          aria-label="View profile"
        >
          <span className="relative shrink-0">
            <span
              className={`block rounded-full transition-shadow ${isSpeaking ? SPEAKING_RING : ''}`}
            >
              <Avatar
                avatarUrl={user?.avatarUrl}
                displayName={user?.displayName || 'Unknown'}
                size="md"
                className="!bg-bg-elevated"
              />
            </span>
            {user?.id && (
              <PresenceDot
                userId={user.id}
                size="sm"
                className="absolute bottom-0 right-0 ring-2 ring-(--row-bg)"
              />
            )}
          </span>
          <span className="min-w-0 flex-1 truncate text-left text-base font-medium text-text">
            {user?.displayName || 'Unknown'}
          </span>
        </button>
        <StatusPicker />
        <button
          type="button"
          className={`${BAR_BUTTON} ${FOOTER_BUTTON} ${
            micOff
              ? 'text-error hover:text-error'
              : 'text-text-muted hover:text-text'
          }`}
          disabled={!isVoiceConnected}
          onClick={() => {
            if (!room) return;
            room.localParticipant.setMicrophoneEnabled(!micEnabled);
            const { soundEnabled, enabledSounds } =
              useNotificationSettingsStore.getState();
            const type = micEnabled ? 'mute' : 'unmute';
            if (soundEnabled && enabledSounds[type]) soundManager.play(type);
          }}
          aria-label={micLabel}
          title={micLabel}
        >
          {/* Out of voice there is no mic to be muted: show it plain, disabled. */}
          {micOff ? (
            <MicrophoneSlashIcon size={BAR_ICON_SIZE} aria-hidden="true" />
          ) : (
            <MicrophoneIcon size={BAR_ICON_SIZE} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className={`${BAR_BUTTON} ${FOOTER_BUTTON} text-text-muted hover:text-text`}
          onClick={() => setOverlay({ type: 'settings' })}
          aria-label="Settings"
          title="Settings"
        >
          <GearIcon size={BAR_ICON_SIZE} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** Footer icon buttons: BAR_BUTTON plus a hover fill and a disabled look. */
const FOOTER_BUTTON =
  'enabled:hover:bg-bg-elevated disabled:cursor-not-allowed disabled:opacity-40';

function ServerBellButton({
  serverId,
  onImage,
}: {
  serverId: string;
  onImage: boolean;
}) {
  const off = useServerBellOff(serverId);
  return (
    <SidebarIconButton
      icon={off ? BellSimpleSlashIcon : BellSimpleIcon}
      label="Notification settings"
      size="header"
      onImage={onImage}
      onClick={() => useNotifyUi.getState().openServerDialog(serverId)}
    />
  );
}

/** Friends / Requests: a row in the DM list that opens a page, not a chat. */
function DMListLink({
  icon: Glyph,
  label,
  page,
  children,
}: {
  icon: Icon;
  label: string;
  page: 'friends' | 'messageRequests';
  children?: ReactNode;
}) {
  // Subscribed here, not in Sidebar, so a pane switch re-renders only this row.
  const active = useTilingStore((s) => s.panes[s.focusedPaneId]?.type === page);
  return (
    <button
      type="button"
      className={`${ROW} ${rowState({ active })} font-medium`}
      aria-current={active ? 'page' : undefined}
      onClick={() => {
        const { focusedPaneId, setPaneContent } = useTilingStore.getState();
        if (focusedPaneId) setPaneContent(focusedPaneId, { type: page });
      }}
    >
      <span className="flex size-6 shrink-0 items-center justify-center">
        <Glyph
          size={ROW_ICON_SIZE}
          className={active ? 'text-accent' : 'text-text-subtle'}
          aria-hidden="true"
        />
      </span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {children}
    </button>
  );
}

const NO_PLACE = {};

function SidebarDMItem({ dm }: { dm: DMChannel }) {
  const currentUserId = useAuthStore((s) => s.user?.id) ?? '';
  const focusedPaneId = useTilingStore((s) => s.focusedPaneId);
  const setPaneContent = useTilingStore((s) => s.setPaneContent);
  const focusedContent = useTilingStore((s) => s.panes[s.focusedPaneId]);

  const channelId = dm.channel?.id ?? '';
  const unreadCount = useVisibleUnread(channelId, NO_PLACE);
  const dmMuted = useOwnMuted('channel', channelId);
  const hasUnread = unreadCount > 0;
  const isGroup = isGroupDM(dm);
  const selfDM = isSelfDM(dm, currentUserId);
  const displayName = getDMDisplayName(dm, currentUserId);
  const self = selfDM ? dm.participants[0] : undefined;
  const other =
    !isGroup && !selfDM
      ? (dm.participants.find((p: { id: string }) => p.id !== currentUserId) as
          | {
              id: string;
              displayName: string;
              username: string;
              avatarUrl?: string;
            }
          | undefined)
      : undefined;
  const active =
    focusedContent?.type === 'dm' &&
    focusedContent.conversationId === channelId;

  const dmContent: PaneContent = { type: 'dm', conversationId: channelId };
  const {
    attributes: dragAttributes,
    listeners: dragListeners,
    setNodeRef: setDragRef,
    isDragging,
  } = useDraggable({
    id: `sidebar-dm-${channelId}`,
    data: {
      type: 'sidebar' as const,
      content: dmContent,
      label: displayName,
      sheet: {
        kind: 'dm',
        id: channelId,
        name: displayName,
        group: isGroup,
        userId: other?.id,
      } satisfies SheetTarget,
    },
  });
  const holdSheet = useHoldOpensSheet();

  return (
    <ObjectMenu
      body={DmMenu}
      props={{
        channelId,
        name: displayName,
        group: isGroup,
        otherUserId: other?.id,
      }}
      // On a phone, holding a row opens its sheet through the drag sensor.
      disabled={holdSheet || isDragging}
    >
      <button
        ref={setDragRef}
        {...dragAttributes}
        {...dragListeners}
        type="button"
        className={`${ROW} ${rowState({ active, unread: hasUnread })} ${
          isDragging ? 'opacity-40' : dmMuted && !active ? MUTED : ''
        }`}
        aria-current={active ? 'page' : undefined}
        onClick={() =>
          setPaneContent(focusedPaneId, {
            type: 'dm',
            conversationId: channelId,
          })
        }
      >
        <span className="relative flex size-6 shrink-0 items-center justify-center">
          {selfDM && self ? (
            <Avatar
              avatarUrl={self.avatarUrl}
              displayName={self.displayName || self.username || 'You'}
              size="sm"
            />
          ) : isGroup ? (
            <span className="flex size-6 items-center justify-center rounded-full bg-bg-tertiary text-text-subtle">
              <UsersThreeIcon size={TRAILING_ICON_SIZE} aria-hidden="true" />
            </span>
          ) : (
            <>
              <Avatar
                avatarUrl={other?.avatarUrl}
                displayName={displayName}
                size="sm"
              />
              {other?.id && (
                <PresenceDot
                  userId={other.id}
                  size="sm"
                  className="absolute -bottom-0.5 -right-0.5 ring-2 ring-(--row-bg)"
                />
              )}
            </>
          )}
        </span>
        <span
          className={`min-w-0 flex-1 truncate text-left ${hasUnread ? 'font-semibold' : ''}`}
        >
          {displayName}
        </span>
        <Trailing>
          {isGroup && (
            <span
              className="text-xs text-text-subtle"
              title={`${dm.participants.length} members`}
            >
              {dm.participants.length}
            </span>
          )}
          {dmMuted && <RowIndicator icon={BellSimpleSlashIcon} label="Muted" />}
          {hasUnread && (
            <CountBadge count={unreadCount} label={`${unreadCount} unread`} />
          )}
        </Trailing>
      </button>
    </ObjectMenu>
  );
}

function CreateGroupInlineForm({
  serverId,
  onDone,
}: {
  serverId: string;
  onDone: () => void;
}) {
  const [name, setName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <form
      className="mt-2 px-1"
      onSubmit={async (e) => {
        e.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) return;
        try {
          await createChannelGroup(serverId, trimmed);
          onDone();
        } catch {
          // Error handled by store
        }
      }}
    >
      <input
        ref={inputRef}
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onDone();
        }}
        onBlur={onDone}
        placeholder="New category name"
        maxLength={100}
        className="w-full rounded-md border border-border bg-bg-surface px-2 py-1 text-sm text-text placeholder:text-text-muted focus:border-accent focus:outline-none"
      />
    </form>
  );
}

/** Server rail tile: 40px (48px touch), radius-md. */
const RAIL_TILE =
  'relative flex size-12 md:size-10 items-center justify-center overflow-hidden rounded-md text-sm font-semibold transition-colors';
const RAIL_SELECTED =
  'bg-accent-subtle text-accent ring-1 ring-inset ring-accent/50';
const RAIL_IDLE =
  'bg-bg-surface text-text-muted hover:bg-bg-elevated hover:text-text';
const RAIL_DASHED =
  'border-2 border-dashed border-border text-text-muted hover:border-accent hover:text-accent';
const RAIL_GLYPH = 20;

/**
 * One server rail slot, with the indicator pill flush to the rail's left
 * edge: 8px for unread, 20px on hover, 32px and mint when selected.
 */
// Forwards ref and props: as ObjectMenu's child it receives the context-menu
// trigger's handlers through Radix Slot.
const RailItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<'div'> & {
    selected?: boolean;
    unread?: boolean;
  }
>(function RailItem(
  { selected = false, unread = false, children, className = '', ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      {...rest}
      className={`group/rail relative flex w-full justify-center ${className}`}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full transition-[height,opacity] duration-150 ${
          selected
            ? 'h-8 bg-accent'
            : unread
              ? 'h-2 bg-text group-hover/rail:h-5'
              : 'h-2 bg-text opacity-0 group-hover/rail:h-5 group-hover/rail:opacity-100'
        }`}
      />
      <div className="relative">{children}</div>
    </div>
  );
});

function ServerIcon({
  serverId,
  serverName,
  iconUrl,
  isSelected,
  onSelect,
}: {
  serverId: string;
  serverName: string;
  iconUrl?: string;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const serverChannels = useChannelStore((s) => s.byServer[serverId]);
  const channelIds = useMemo(
    () => (serverChannels ?? []).map((ch) => ch.id),
    [serverChannels],
  );
  const hasUnread = useVisibleUnreadSum(channelIds) > 0;

  // Show the static thumbnail by default; swap to the full (possibly animated) URL on hover.
  // resolveMediaUrl handles both origin and federated server URLs/tokens.
  const iconSrc = iconUrl
    ? resolveMediaUrl(serverId, iconUrl, { thumb: !hovered }) || undefined
    : undefined;
  const muted = useOwnMuted('server', serverId);
  // Notification preferences live on the origin; a federated server has none.
  const federated = useFederationStore((s) => !!s.serverIndex[serverId]);

  return (
    // Leaving or managing a federated server happens on its origin.
    <ObjectMenu body={ServerMenu} props={{ serverId }} disabled={federated}>
      <RailItem selected={isSelected} unread={hasUnread}>
        <button
          type="button"
          className={`${RAIL_TILE} ${muted && !isSelected ? MUTED : ''} ${
            isSelected ? (iconSrc ? '' : RAIL_SELECTED) : RAIL_IDLE
          }`}
          aria-current={isSelected ? 'page' : undefined}
          title={serverName}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onClick={onSelect}
        >
          {iconSrc ? (
            <img src={iconSrc} alt="" className="h-full w-full object-cover" />
          ) : (
            serverName.charAt(0).toUpperCase()
          )}
        </button>
        {/* Outside the button: its overflow-hidden would clip the badge. */}
        {muted && (
          <span className="pointer-events-none absolute -bottom-1 -right-1 flex size-4 items-center justify-center rounded-full bg-bg-overlay text-text-subtle">
            <BellSimpleSlashIcon size={11} weight="fill" aria-hidden="true" />
          </span>
        )}
      </RailItem>
    </ObjectMenu>
  );
}

/** The ungrouped Text / Voice channels under a header that is a drop target. */
function UngroupedSection({
  slotId,
  label,
  createLabel,
  onCreate,
  className = '',
  children,
}: {
  slotId: 'text' | 'voice';
  label: string;
  createLabel: string;
  onCreate?: () => void;
  className?: string;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const { reveal } = useChannelReorder();
  const { setNodeRef, isTarget } = useCategoryDropSlot('', slotId);

  // A channel moved out of a category lands here; show it.
  useEffect(() => {
    if (reveal?.groupId === '') setCollapsed(false);
  }, [reveal]);

  return (
    <div className={`flex flex-col gap-0.5 max-md:gap-1 ${className}`}>
      <SectionHeader
        ref={setNodeRef}
        label={label}
        collapsed={collapsed}
        onToggle={() => setCollapsed((c) => !c)}
        isTarget={isTarget}
        actions={
          onCreate && (
            <SidebarIconButton
              icon={PlusIcon}
              label={createLabel}
              onClick={onCreate}
            />
          )
        }
      />
      {!collapsed && children}
    </div>
  );
}

function SidebarChannelGroup({
  groupId,
  groupName,
  channels,
  serverId,
  onCreateChannel,
  onEditSettings,
  showSyncIndicators,
}: {
  groupId: string;
  groupName: string;
  channels: {
    id: string;
    name: string;
    type: ChannelType;
    isPrivate: boolean;
    voiceTextChannelId?: string;
  }[];
  serverId?: string;
  onCreateChannel?: () => void;
  onEditSettings?: () => void;
  showSyncIndicators?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const { reveal } = useChannelReorder();
  const { setNodeRef: setHeaderDropRef, isTarget } =
    useCategoryDropSlot(groupId);

  // Open a collapsed category when a channel is moved into it, so the moved
  // row (and keyboard focus) can be seen.
  useEffect(() => {
    if (reveal?.groupId === groupId) setCollapsed(false);
  }, [reveal, groupId]);

  const groupMuted = useOwnMuted('category', groupId);

  return (
    <div
      className={`mt-4 flex flex-col gap-0.5 max-md:gap-1 ${groupMuted ? '[&_[data-channel-row]]:opacity-45' : ''}`}
      data-group-id={groupId}
    >
      <ObjectMenu
        body={CategoryMenu}
        props={{ groupId, serverId: serverId ?? '' }}
        disabled={!serverId}
      >
        <SectionHeader
          ref={setHeaderDropRef}
          label={groupName}
          collapsed={collapsed}
          onToggle={() => setCollapsed(!collapsed)}
          isTarget={isTarget}
          muted={groupMuted}
          hoverActions={
            onEditSettings && (
              <SidebarIconButton
                icon={GearIcon}
                label={`Edit settings for ${groupName}`}
                onClick={onEditSettings}
              />
            )
          }
          actions={
            onCreateChannel && (
              <SidebarIconButton
                icon={PlusIcon}
                label={`Create channel in ${groupName}`}
                onClick={onCreateChannel}
              />
            )
          }
        />
      </ObjectMenu>
      {!collapsed &&
        channels.map((channel) => (
          <SidebarChannelItem
            key={channel.id}
            channelId={channel.id}
            channelName={channel.name}
            channelType={channel.type}
            isPrivate={channel.isPrivate}
            serverId={serverId}
            channelGroupId={groupId}
            voiceTextChannelId={channel.voiceTextChannelId}
            showSyncIndicator={showSyncIndicators}
          />
        ))}
    </div>
  );
}

function SidebarChannelItem({
  channelId,
  channelName,
  channelType,
  isPrivate,
  serverId,
  channelGroupId,
  voiceTextChannelId,
  showSyncIndicator,
}: {
  channelId: string;
  channelName: string;
  channelType: ChannelType;
  isPrivate: boolean;
  serverId?: string;
  channelGroupId?: string;
  voiceTextChannelId?: string;
  showSyncIndicator?: boolean;
}) {
  const focusedPaneId = useTilingStore((s) => s.focusedPaneId);
  const setPaneContent = useTilingStore((s) => s.setPaneContent);
  const focusedContent = useTilingStore((s) => s.panes[s.focusedPaneId]);
  // For voice channels, show unread count from the companion text channel.
  const unreadChannelId = voiceTextChannelId || channelId;
  const place = useMemo(
    () => ({ serverId, categoryId: channelGroupId }),
    [serverId, channelGroupId],
  );
  const unreadCount = useVisibleUnread(unreadChannelId, place);

  const { connect: voiceConnect } = useVoiceConnection();
  const isVoice = channelType === ChannelType.VOICE;
  const content: PaneContent = isVoice
    ? { type: 'voice', channelId }
    : { type: 'channel', channelId };
  const isDefaultFallback = useChannelStore((s) => {
    if (focusedContent?.type !== 'empty' || !serverId) return false;
    const channels = s.byServer[serverId];
    const firstText = channels?.find((c) => c.type === ChannelType.TEXT);
    return firstText?.id === channelId;
  });
  const active =
    ((focusedContent?.type === 'channel' || focusedContent?.type === 'voice') &&
      focusedContent.channelId === channelId) ||
    isDefaultFallback;

  const channelDataType = isVoice ? 'voice' : isPrivate ? 'private' : 'text';
  const ownMuted = useOwnMuted('channel', channelId);
  const hasUnread = unreadCount > 0;

  // Check if this channel has diverged permissions from its category
  const permissionsSynced = useChannelStore((s) => {
    if (!serverId) return true;
    const ch = s.byServer[serverId]?.find((c) => c.id === channelId);
    return ch?.permissionsSynced ?? true;
  });
  const showDiverged =
    showSyncIndicator && !!channelGroupId && !permissionsSynced;

  const participants = useVoiceParticipantsStore((s) => s.byChannel[channelId]);
  const voiceParticipants = isVoice && participants ? participants : EMPTY_ARR;
  const currentVoiceChannelId = useVoiceStore((s) => s.channelId);
  const isInSameChannel = currentVoiceChannelId === channelId;
  const isMobile = useMobile();
  const currentUserId = useAuthStore((s) => s.user?.id);
  const showStreamPreview = !isMobile;

  const {
    attributes: dragAttributes,
    listeners: dragListeners,
    setNodeRef: setDragRef,
    isDragging,
  } = useDraggable({
    id: `sidebar-channel-${channelId}`,
    data: {
      type: 'sidebar' as const,
      content,
      label: channelName,
      sheet: serverId
        ? ({
            kind: 'channel',
            id: channelId,
            serverId,
            groupId: channelGroupId,
          } satisfies SheetTarget)
        : undefined,
    },
  });
  const holdSheet = useHoldOpensSheet();
  const { setNodeRef: setDropRef, edge: dropEdge } = useChannelDropSlot(
    channelId,
    channelGroupId ?? '',
  );
  const rowRef = useRef<HTMLElement | null>(null);
  const setRowRef = useCallback(
    (node: HTMLElement | null) => {
      rowRef.current = node;
      setDragRef(node);
      setDropRef(node);
    },
    [setDragRef, setDropRef],
  );
  useKeepFocusAfterMove(channelId, rowRef);
  const {
    enabled: canMove,
    hintId: moveHintId,
    moveByKeyboard,
  } = useChannelReorder();

  const occupied = voiceParticipants.length > 0;
  const iconColor = active
    ? 'text-accent'
    : isVoice && occupied
      ? 'text-success'
      : 'text-text-subtle';
  const TypeGlyph = isVoice ? SpeakerHighIcon : HashIcon;
  const open = () => {
    setPaneContent(focusedPaneId, content);
    if (isVoice && useVoiceStore.getState().channelId !== channelId)
      voiceConnect(channelId, channelName);
  };

  return (
    <div className="relative">
      <ChannelDropLine edge={dropEdge} />
      <ObjectMenu
        body={ChannelMenu}
        props={{ channelId, serverId: serverId ?? '' }}
        // On a phone, holding a row opens its sheet through the drag sensor.
        disabled={isDragging || holdSheet || !serverId}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: div required to avoid nested <button> (inner gear icon is a real button) */}
        <div
          ref={setRowRef}
          {...dragAttributes}
          {...dragListeners}
          role="button"
          tabIndex={0}
          aria-current={active ? 'page' : undefined}
          data-channel-row={channelId}
          {...(canMove && {
            'aria-describedby': moveHintId,
            'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown',
          })}
          className={`${ROW} ${rowState({ active, unread: hasUnread })} cursor-pointer touch-manipulation select-none [-webkit-touch-callout:none] ${
            isDragging ? 'opacity-40' : ownMuted && !active ? MUTED : ''
          }`}
          onClick={open}
          onKeyDown={(e) => {
            if (
              canMove &&
              e.altKey &&
              !e.ctrlKey &&
              !e.metaKey &&
              !e.shiftKey &&
              (e.key === 'ArrowUp' || e.key === 'ArrowDown')
            ) {
              e.preventDefault();
              moveByKeyboard(channelId, e.key === 'ArrowUp' ? -1 : 1);
              return;
            }
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              open();
            }
          }}
          data-channel-type={channelDataType}
        >
          <RowIcon className={iconColor}>
            <TypeGlyph size={ROW_ICON_SIZE} aria-hidden="true" />
            {isPrivate && (
              // Knocked out of the glyph with the row's own background.
              <CornerBadge
                icon={LockSimpleIcon}
                label="Private channel"
                className="bg-(--row-bg) transition-colors"
              />
            )}
          </RowIcon>
          <span
            className={`min-w-0 flex-1 truncate text-left ${hasUnread ? 'font-semibold' : ''} ${isVoice && occupied ? 'text-text' : ''}`}
          >
            {channelName}
          </span>
          <Trailing>
            {showDiverged && (
              <RowIndicator
                icon={LinkBreakIcon}
                label="Permissions diverged from category"
              />
            )}
            {ownMuted && (
              <RowIndicator icon={BellSimpleSlashIcon} label="Muted" />
            )}
            {hasUnread && (
              <CountBadge count={unreadCount} label={`${unreadCount} unread`} />
            )}
            {serverId && (
              <HoverReveal pinned={active}>
                <SidebarIconButton
                  icon={GearIcon}
                  label="Channel settings"
                  tabIndex={-1}
                  onClick={(e) => {
                    e.stopPropagation();
                    openChannelSettingsPane(serverId, channelId);
                  }}
                />
              </HoverReveal>
            )}
          </Trailing>
        </div>
      </ObjectMenu>

      {isVoice && voiceParticipants.length > 0 && (
        <div
          className="flex flex-col gap-0.5 pt-0.5"
          data-voice-participants={channelName}
        >
          <MaybeStreamPreview
            enabled={showStreamPreview}
            channelId={channelId}
            channelName={channelName}
            sameChannel={isInSameChannel}
          >
            {voiceParticipants.map((p) => {
              const isSelf = p.userId === currentUserId;
              const el = (
                <SidebarVoiceParticipant
                  userId={p.userId}
                  isMuted={p.isMuted}
                  isDeafened={p.isDeafened}
                  isStreamingVideo={p.isStreamingVideo}
                  serverId={serverId}
                  channelId={channelId}
                  channelName={channelName}
                />
              );
              if (showStreamPreview && p.isStreamingVideo && !isSelf) {
                return (
                  <StreamPreviewTrigger key={p.userId} participantId={p.userId}>
                    {el}
                  </StreamPreviewTrigger>
                );
              }
              return <div key={p.userId}>{el}</div>;
            })}
          </MaybeStreamPreview>
        </div>
      )}
    </div>
  );
}

function MaybeStreamPreview({
  enabled,
  channelId,
  channelName,
  sameChannel,
  children,
}: {
  enabled: boolean;
  channelId: string;
  channelName: string;
  sameChannel: boolean;
  children: ReactNode;
}) {
  return enabled ? (
    <StreamPreviewTrackProvider
      channelId={channelId}
      channelName={channelName}
      sameChannel={sameChannel}
    >
      {children}
    </StreamPreviewTrackProvider>
  ) : (
    children
  );
}

function useSidebarSpeaking(userId: string): boolean {
  const currentUserId = useAuthStore((s) => s.user?.id);
  const isLocal = userId === currentUserId;
  const room = useMaybeRoomContext();
  const participant = room
    ? isLocal
      ? room.localParticipant
      : room.remoteParticipants.get(userId)
    : undefined;
  const localSpeaking = useLocalSpeaking();
  // useIsSpeaking throws without a participant or ParticipantContext,
  // so fall back to localParticipant (whose speaking state we ignore for remotes).
  const probedSpeaking = useIsSpeaking(participant ?? room?.localParticipant);
  if (!participant) return false;
  return isLocal ? localSpeaking : probedSpeaking;
}

function SidebarVoiceParticipant({
  userId,
  isMuted,
  isDeafened,
  isStreamingVideo,
  serverId,
  channelId,
  channelName,
}: {
  userId: string;
  isMuted: boolean;
  isDeafened: boolean;
  isStreamingVideo?: boolean;
  serverId?: string;
  channelId: string;
  channelName: string;
}) {
  const displayName = useDisplayName(userId, serverId);
  const avatarUrl = useUsersStore((s) => s.profiles[userId]?.avatarUrl);
  const isSpeaking = useSidebarSpeaking(userId);
  const mutedForMe = useAudioSettingsStore((s) => !!s.locallyMuted[userId]);

  return (
    <ObjectMenu
      body={UserMenu}
      props={{
        userId,
        serverId,
        voice: { channelId, channelName, streaming: !!isStreamingVideo },
      }}
    >
      {/* Indented so the avatar sits under the channel name (36px in). */}
      <div
        className={`${PARTICIPANT_ROW} ${rowState({ active: false })}`}
        data-participant-row
      >
        <span
          className={`shrink-0 rounded-full transition-shadow ${isSpeaking ? SPEAKING_RING : ''}`}
        >
          <Avatar avatarUrl={avatarUrl} displayName={displayName} size="xs" />
        </span>
        <span
          className={`min-w-0 flex-1 truncate ${isSpeaking ? 'text-text' : ''}`}
        >
          {displayName}
        </span>
        <Trailing>
          {isStreamingVideo && (
            <RowIndicator
              icon={MonitorIcon}
              label="Sharing screen"
              className="text-success"
            />
          )}
          {isDeafened ? (
            <RowIndicator
              icon={EarSlashIcon}
              label="Deafened"
              className="text-error"
            />
          ) : (
            isMuted && <RowIndicator icon={MicrophoneSlashIcon} label="Muted" />
          )}
          {mutedForMe && (
            <RowIndicator icon={SpeakerSlashIcon} label="Muted for you" />
          )}
        </Trailing>
      </div>
    </ObjectMenu>
  );
}
