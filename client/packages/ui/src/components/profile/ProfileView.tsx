import {
  blockUser,
  getMutualFriends,
  getMutualServers,
  getPresence,
  getProfile,
  getUserVoiceActivity,
  PLATFORM_LABELS,
  type StoredServer,
  type StoredUser,
  type StoredUserConnection,
  unblockUser,
  useAuthStore,
  useBlockStore,
  useUsersStore,
  type VoiceActivity,
} from '@meza/core';
import {
  ArrowSquareOutIcon,
  ChatCircleIcon,
  FlagIcon,
  PencilSimpleIcon,
  ProhibitIcon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { voiceConnect } from '../../hooks/useVoiceConnection.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import {
  openProfileEditor,
  openProfilePane,
  useTilingStore,
} from '../../stores/tiling.ts';
import { openDM } from '../chat/UserMenu.tsx';
import { VerificationBadge } from '../security/VerificationBadge.tsx';
import { ConfirmDialog } from '../settings/SettingsPrimitives.tsx';
import { Avatar } from '../shared/Avatar.tsx';
import { ReportModal } from '../shared/ReportModal.tsx';
import { FriendActionButtons } from './ProfileActions.tsx';
import {
  PrivateProfileNote,
  ProfileAbout,
  ProfileAvatar,
  ProfileBanner,
  ProfileDates,
  ProfileIdentity,
  ProfileRoles,
  ProfileSection,
  useServerMembership,
} from './ProfileCard.tsx';
import { MutualServerList, VoiceActivityList } from './ProfilePopoverCard.tsx';
import { useFriendActions } from './useFriendActions.ts';

interface ProfileViewProps {
  userId: string;
  /** The server it was opened from: their roles there and join date. */
  serverId?: string;
}

type ViewState = 'loading' | 'error' | 'not-found' | 'ready';

const primaryButton =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-black transition-colors hover:bg-accent-hover disabled:opacity-50';
const quietButton =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-bg-surface px-3 py-1.5 text-sm font-medium text-text-muted transition-colors hover:bg-bg-elevated hover:text-text disabled:opacity-50';

export function ProfileView({ userId, serverId }: ProfileViewProps) {
  const currentUserId = useAuthStore((s) => s.user?.id);
  const profile = useUsersStore((s) => s.profiles[userId]) ?? null;
  const [viewState, setViewState] = useState<ViewState>(
    profile ? 'ready' : 'loading',
  );
  const isOwnProfile = currentUserId === userId;
  const isBlocked = useBlockStore((s) => s.isBlocked(userId));
  const [voiceActivity, setVoiceActivity] = useState<VoiceActivity[]>([]);
  const [mutualServers, setMutualServers] = useState<StoredServer[]>([]);
  const [mutualFriends, setMutualFriends] = useState<StoredUser[]>([]);
  const membership = useServerMembership(userId, serverId);

  const profileFetchIdRef = useRef(0);
  const fetchProfile = useCallback(async () => {
    const id = ++profileFetchIdRef.current;
    if (!useUsersStore.getState().profiles[userId]) setViewState('loading');
    try {
      await getProfile(userId);
      if (id === profileFetchIdRef.current) setViewState('ready');
    } catch (err) {
      if (id !== profileFetchIdRef.current) return;
      if (err instanceof Error && err.message === 'User not found') {
        setViewState('not-found');
      } else if (!useUsersStore.getState().profiles[userId]) {
        setViewState('error');
      }
    }
  }, [userId]);

  useEffect(() => {
    fetchProfile();
    getPresence(userId).catch(() => {});
    return () => {
      profileFetchIdRef.current++;
    };
  }, [fetchProfile, userId]);

  // Mutual servers, friends and voice; skipped for yourself and across a block.
  const mutualFetchIdRef = useRef(0);
  useEffect(() => {
    const id = ++mutualFetchIdRef.current;
    setVoiceActivity([]);
    setMutualServers([]);
    setMutualFriends([]);
    if (isOwnProfile || isBlocked) return;
    const keep = () => id === mutualFetchIdRef.current;
    getUserVoiceActivity(userId)
      .then((va) => keep() && setVoiceActivity(va))
      .catch(() => {});
    getMutualServers(userId)
      .then((ms) => keep() && setMutualServers(ms))
      .catch(() => {});
    getMutualFriends(userId)
      .then((mf) => keep() && setMutualFriends(mf))
      .catch(() => {});
    return () => {
      mutualFetchIdRef.current++;
    };
  }, [userId, isOwnProfile, isBlocked]);

  if (viewState === 'not-found') {
    return (
      <CenteredMessage>This account doesn’t exist anymore.</CenteredMessage>
    );
  }
  if (viewState === 'error' && !profile) {
    return (
      <CenteredMessage>
        <span>Couldn’t load this profile.</span>
        <button type="button" className={quietButton} onClick={fetchProfile}>
          Try again
        </button>
      </CenteredMessage>
    );
  }
  if (!profile) return <ProfileSkeleton />;

  const limited = !!profile.profileLimited;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto" data-testid="profile-view">
        <div className="mx-auto w-full max-w-3xl md:px-6 md:py-6">
          <ProfileBanner profile={profile} className="md:rounded-xl" />
          <div className="px-4 md:px-6">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="-mt-12">
                <ProfileAvatar
                  profile={profile}
                  userId={userId}
                  size="2xl"
                  ringClass="ring-bg-base"
                />
              </div>
              <HeaderActions
                userId={userId}
                profile={profile}
                isOwnProfile={isOwnProfile}
                isBlocked={isBlocked}
              />
            </div>

            <div className="mt-3">
              <ProfileIdentity
                profile={profile}
                userId={userId}
                serverId={serverId}
                nickname={membership.nickname}
                large
              />
            </div>

            <div className="mt-6 grid gap-6 pb-8 md:grid-cols-[minmax(0,1fr)_240px]">
              <div className="min-w-0 space-y-6">
                {limited ? (
                  <PrivateProfileNote />
                ) : (
                  <>
                    <ProfileAbout bio={profile.bio} />
                    <ConnectionList connections={profile.connections} />
                  </>
                )}
                {isOwnProfile && !profile.bio && !limited && (
                  <p className="text-sm text-text-muted">
                    Your profile has no bio yet.{' '}
                    <button
                      type="button"
                      className="text-accent hover:underline"
                      onClick={openProfileEditor}
                    >
                      Add one
                    </button>
                  </p>
                )}
                <VoiceActivityList
                  activity={voiceActivity}
                  onJoin={(va) => {
                    useNavigationStore.getState().selectServer(va.serverId);
                    const { focusedPaneId, setPaneContent, closeOverlay } =
                      useTilingStore.getState();
                    closeOverlay();
                    setPaneContent(focusedPaneId, {
                      type: 'voice',
                      channelId: va.channelId,
                    });
                    voiceConnect(va.channelId, va.channelName);
                  }}
                />
              </div>
              <aside className="min-w-0 space-y-6">
                {serverId && membership.isMember && (
                  <ProfileRoles
                    roles={membership.roles}
                    userId={userId}
                    serverId={serverId}
                  />
                )}
                <ProfileDates
                  createdAt={profile.createdAt}
                  joinedAt={membership.joinedAt}
                  serverName={membership.serverName}
                />
                {!isOwnProfile && (
                  <MutualServerList
                    servers={mutualServers}
                    onNavigate={(sId) => {
                      useTilingStore.getState().closeOverlay();
                      useNavigationStore.getState().selectServer(sId);
                    }}
                  />
                )}
                {!isOwnProfile && (
                  <MutualFriendList
                    friends={mutualFriends}
                    serverId={serverId}
                  />
                )}
              </aside>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function HeaderActions({
  userId,
  profile,
  isOwnProfile,
  isBlocked,
}: {
  userId: string;
  profile: StoredUser;
  isOwnProfile: boolean;
  isBlocked: boolean;
}) {
  const friend = useFriendActions(userId, profile);
  const [confirmBlock, setConfirmBlock] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [unblocking, setUnblocking] = useState(false);
  const name = profile.displayName || profile.username;

  if (isOwnProfile) {
    return (
      <button
        type="button"
        className={primaryButton}
        onClick={openProfileEditor}
      >
        <PencilSimpleIcon size={16} aria-hidden="true" />
        Edit profile
      </button>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <VerificationBadge userId={userId} />
        {!isBlocked && (
          <button
            type="button"
            className={primaryButton}
            onClick={() => {
              useTilingStore.getState().closeOverlay();
              openDM(userId);
            }}
          >
            <ChatCircleIcon size={16} weight="fill" aria-hidden="true" />
            Message
          </button>
        )}
        {!isBlocked && <FriendActionButtons {...friend} />}
        {isBlocked ? (
          <button
            type="button"
            className={quietButton}
            disabled={unblocking}
            onClick={async () => {
              setUnblocking(true);
              try {
                await unblockUser(userId);
              } catch {
                // The button stays; the block store is unchanged.
              } finally {
                setUnblocking(false);
              }
            }}
          >
            {unblocking ? 'Unblocking…' : 'Unblock'}
          </button>
        ) : (
          <button
            type="button"
            className={`${quietButton} hover:text-error`}
            onClick={() => setConfirmBlock(true)}
            aria-label="Block"
            title="Block"
          >
            <ProhibitIcon size={16} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={`${quietButton} hover:text-error`}
          onClick={() => setReportOpen(true)}
          aria-label="Report user"
          title="Report"
        >
          <FlagIcon size={16} aria-hidden="true" />
        </button>
      </div>
      {friend.error && <p className="text-xs text-error">{friend.error}</p>}
      <ConfirmDialog
        open={confirmBlock}
        onOpenChange={setConfirmBlock}
        title={`Block ${name}?`}
        description="They won’t be able to message you or send you friend requests, and you won’t see their profile. You can unblock them here or in Privacy & Safety."
        confirmLabel="Block"
        onConfirm={() => blockUser(userId)}
        errorFallback="Couldn’t block them. Try again."
      />
      <ReportModal
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        target={{ kind: 'user', userId }}
      />
    </div>
  );
}

function ConnectionList({
  connections,
}: {
  connections: StoredUserConnection[];
}) {
  if (connections.length === 0) return null;
  return (
    <ProfileSection title="Links">
      <ul className="flex flex-wrap gap-2">
        {connections.map((c) => (
          <li key={`${c.platform}-${c.url}`}>
            <a
              href={c.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md bg-bg-surface px-2.5 py-1 text-sm text-text transition-colors hover:bg-bg-elevated"
            >
              <span className="text-text-muted">
                {PLATFORM_LABELS[c.platform] ?? c.platform}
              </span>
              {c.label && <span>{c.label}</span>}
              <ArrowSquareOutIcon
                size={12}
                aria-hidden="true"
                className="text-text-subtle"
              />
            </a>
          </li>
        ))}
      </ul>
    </ProfileSection>
  );
}

function MutualFriendList({
  friends,
  serverId,
}: {
  friends: StoredUser[];
  serverId?: string;
}) {
  if (friends.length === 0) return null;
  return (
    <ProfileSection
      title={`${friends.length} mutual friend${friends.length === 1 ? '' : 's'}`}
    >
      <div className="-mx-1 flex flex-col">
        {friends.map((f) => (
          <button
            key={f.id}
            type="button"
            className="flex items-center gap-2 rounded px-1 py-1 text-left transition-colors hover:bg-bg-surface"
            onClick={() => openProfilePane(f.id, { serverId })}
          >
            <Avatar
              avatarUrl={f.avatarUrl}
              displayName={f.displayName || f.username}
              size="sm"
            />
            <span className="truncate text-sm text-text">
              {f.displayName || f.username}
            </span>
          </button>
        ))}
      </div>
    </ProfileSection>
  );
}

function CenteredMessage({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 text-sm text-text-muted">
      {children}
    </div>
  );
}

function ProfileSkeleton() {
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      role="status"
      aria-label="Loading profile"
    >
      <div className="mx-auto w-full max-w-3xl animate-pulse md:px-6 md:py-6">
        <div className="aspect-[3/1] w-full bg-bg-surface md:rounded-xl" />
        <div className="px-4 md:px-6">
          <div className="-mt-12 h-24 w-24 rounded-full bg-bg-elevated ring-4 ring-bg-base" />
          <div className="mt-3 space-y-2">
            <div className="h-6 w-40 rounded bg-bg-surface" />
            <div className="h-4 w-28 rounded bg-bg-surface" />
            <div className="mt-6 h-16 w-full rounded bg-bg-surface" />
          </div>
        </div>
      </div>
    </div>
  );
}
