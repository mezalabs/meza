import {
  getFreshProfile,
  getMutualServers,
  getPresence,
  getProfile,
  getUserVoiceActivity,
  resolveIconUrl,
  type StoredServer,
  type StoredUser,
  useAuthStore,
  useBlockStore,
  useUsersStore,
  type VoiceActivity,
} from '@meza/core';
import {
  ChatCircleIcon,
  PencilSimpleIcon,
  SpeakerHighIcon,
  UserIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { claimTouch } from '../../hooks/useLongPress.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { voiceConnect } from '../../hooks/useVoiceConnection.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import {
  openProfileEditor,
  openProfilePane,
  useTilingStore,
} from '../../stores/tiling.ts';
import { openDM } from '../chat/UserMenu.tsx';
import { FriendActionButtons } from './ProfileActions.tsx';
import { ProfileCardBody, ProfileSection } from './ProfileCard.tsx';
import { useFriendActions } from './useFriendActions.ts';

interface ProfilePopoverCardProps {
  userId: string;
  serverId?: string;
  children: ReactNode;
}

// The card is a sheet on phones: no room beside the name for a popover.
const sheetClass =
  'fixed inset-x-0 bottom-0 z-50 max-h-[90vh] overflow-y-auto rounded-t-2xl border-t border-border bg-bg-overlay pb-[env(safe-area-inset-bottom)] shadow-lg animate-slide-up focus:outline-none';

export function ProfilePopoverCard({
  userId,
  serverId,
  children,
}: ProfilePopoverCardProps) {
  const [open, setOpen] = useState(false);
  const isMobile = useMobile();
  const close = useCallback(() => setOpen(false), []);
  const content = open && (
    <ProfileCardContent userId={userId} serverId={serverId} onClose={close} />
  );

  if (isMobile) {
    return (
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger asChild>{children}</Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in" />
          <Dialog.Content
            className={sheetClass}
            aria-describedby={undefined}
            // React events bubble out of the portal to the row that opened
            // the card: keep a long-press on the card from opening its menu.
            onTouchStart={(e) => claimTouch(e.nativeEvent)}
          >
            <Dialog.Title className="sr-only">Profile</Dialog.Title>
            {content}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    );
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild onContextMenu={() => setOpen(false)}>
        {children}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="z-50 max-h-[min(640px,var(--radix-popover-content-available-height))] w-[340px] overflow-y-auto rounded-lg border border-border bg-bg-overlay shadow-lg data-[state=open]:animate-scale-in data-[state=closed]:animate-scale-out"
          side="right"
          align="start"
          sideOffset={8}
          collisionPadding={16}
          aria-label="Profile"
          // React events bubble out of the portal to the row that opened
          // the card, so a long-press or right-click on the card would open
          // that row's menu behind it. A role's own menu handles them first.
          // Touch screens: our long-press (ObjectMenu's sheet).
          onTouchStart={(e) => claimTouch(e.nativeEvent)}
          // Desktop: stop at the card, leaving the browser's own menu.
          onContextMenu={(e) => e.stopPropagation()}
          // Desktop with a touchscreen or pen: Radix's long-press timer.
          onPointerDown={(e) => {
            if (e.pointerType !== 'mouse') e.stopPropagation();
          }}
        >
          {content}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

type LoadState = 'loading' | 'ready' | 'error';

function ProfileCardContent({
  userId,
  serverId,
  onClose,
}: {
  userId: string;
  serverId?: string;
  onClose: () => void;
}) {
  const currentUserId = useAuthStore((s) => s.user?.id);
  const profile = useUsersStore((s) => s.profiles[userId]) ?? null;
  const [load, setLoad] = useState<LoadState>(profile ? 'ready' : 'loading');
  const [voiceActivity, setVoiceActivity] = useState<VoiceActivity[]>([]);
  const [mutualServers, setMutualServers] = useState<StoredServer[]>([]);
  const [attempt, setAttempt] = useState(0);

  const isOwnProfile = currentUserId === userId;
  const isBlocked = useBlockStore((s) => s.isBlocked(userId));

  // Discards what an earlier open (or retry) fetched.
  const fetchIdRef = useRef(0);

  // A userUpdate carries identity only and marks the held profile stale, so
  // an open card refetches to show a changed bio, banner or colours too.
  // (A member-list load leaves it fresh.)
  const fetched = useUsersStore(
    (s) => s.profileFetchedAt[userId] !== undefined,
  );
  const wasFetchedRef = useRef(fetched);
  useEffect(() => {
    if (wasFetchedRef.current && !fetched) getProfile(userId).catch(() => {});
    wasFetchedRef.current = fetched;
  }, [userId, fetched]);

  // Runs per user opened (and per retry), not per profile change: the
  // profile it fetches lands in the store, which re-renders this anyway.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is the retry trigger
  useEffect(() => {
    const id = ++fetchIdRef.current;
    if (!useUsersStore.getState().profiles[userId]) setLoad('loading');

    const withMutuals = !isOwnProfile && !isBlocked;
    getPresence(userId, { maxAgeMs: 30_000 }).catch(() => {});
    if (withMutuals) {
      getUserVoiceActivity(userId, { maxAgeMs: 15_000 })
        .then((va) => id === fetchIdRef.current && setVoiceActivity(va))
        .catch(() => {});
      // Reopening a card soon after reuses these instead of refetching.
      getMutualServers(userId, { maxAgeMs: 60_000 })
        .then((ms) => id === fetchIdRef.current && setMutualServers(ms))
        .catch(() => {});
    }
    // A full profile fetched in the last 5 minutes is reused. A userUpdate
    // event (identity only) or the member list makes it stale, so the card
    // then asks GetProfile, which applies visibility and blocks.
    getFreshProfile(userId)
      .then(() => id === fetchIdRef.current && setLoad('ready'))
      .catch(() => {
        if (id !== fetchIdRef.current) return;
        // A stale profile still beats an error.
        setLoad(useUsersStore.getState().profiles[userId] ? 'ready' : 'error');
      });
    return () => {
      fetchIdRef.current++;
    };
  }, [userId, isOwnProfile, isBlocked, attempt]);

  if (!profile) {
    if (load === 'error') {
      return (
        <div className="flex flex-col items-center gap-3 px-4 py-8 text-sm text-text-muted">
          <span>Couldn’t load this profile.</span>
          <button
            type="button"
            className="rounded-md bg-bg-surface px-3 py-1.5 font-medium text-text hover:bg-bg-elevated"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Try again
          </button>
        </div>
      );
    }
    return <ProfileCardSkeleton />;
  }

  return (
    <div data-testid="profile-card">
      <ProfileCardBody profile={profile} userId={userId} serverId={serverId}>
        <VoiceActivityList
          activity={voiceActivity}
          onJoin={(va) => {
            onClose();
            useNavigationStore.getState().selectServer(va.serverId);
            const { focusedPaneId, setPaneContent } = useTilingStore.getState();
            setPaneContent(focusedPaneId, {
              type: 'voice',
              channelId: va.channelId,
            });
            voiceConnect(va.channelId, va.channelName);
          }}
        />
        {!isOwnProfile && (
          <MutualServerList
            servers={mutualServers}
            limit={3}
            onNavigate={(sId) => {
              onClose();
              useNavigationStore.getState().selectServer(sId);
            }}
          />
        )}
        <CardActions
          userId={userId}
          serverId={serverId}
          profile={profile}
          isOwnProfile={isOwnProfile}
          isBlocked={isBlocked}
          onClose={onClose}
        />
      </ProfileCardBody>
    </div>
  );
}

function CardActions({
  userId,
  serverId,
  profile,
  isOwnProfile,
  isBlocked,
  onClose,
}: {
  userId: string;
  serverId?: string;
  profile: StoredUser;
  isOwnProfile: boolean;
  isBlocked: boolean;
  onClose: () => void;
}) {
  const friend = useFriendActions(userId, profile);
  const viewProfile = (
    <button
      type="button"
      className={secondaryButton}
      onClick={() => {
        onClose();
        openProfilePane(userId, { serverId });
      }}
      aria-label="View full profile"
      title="View full profile"
    >
      <UserIcon size={16} aria-hidden="true" />
    </button>
  );

  if (isOwnProfile) {
    return (
      <div className="flex gap-2 border-t border-border pt-3">
        <button
          type="button"
          className={`${primaryButton} flex-1`}
          onClick={() => {
            onClose();
            openProfileEditor();
          }}
        >
          <PencilSimpleIcon size={16} aria-hidden="true" />
          Edit profile
        </button>
        {viewProfile}
      </div>
    );
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap gap-2">
        {!isBlocked && (
          <button
            type="button"
            className={`${primaryButton} flex-1`}
            onClick={() => {
              onClose();
              openDM(userId);
            }}
          >
            <ChatCircleIcon size={16} weight="fill" aria-hidden="true" />
            Message
          </button>
        )}
        {!isBlocked && <FriendActionButtons {...friend} compact />}
        {viewProfile}
      </div>
      {friend.error && <p className="text-xs text-error">{friend.error}</p>}
      {isBlocked && (
        <p className="text-xs text-text-muted">You’ve blocked this person.</p>
      )}
    </div>
  );
}

const primaryButton =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-black transition-colors hover:bg-accent-hover disabled:opacity-50';
const secondaryButton =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-bg-surface px-3 py-1.5 text-sm font-medium text-text transition-colors hover:bg-bg-elevated disabled:opacity-50';

export function VoiceActivityList({
  activity,
  onJoin,
}: {
  activity: VoiceActivity[];
  onJoin: (va: VoiceActivity) => void;
}) {
  if (activity.length === 0) return null;
  return (
    <ProfileSection title="In voice">
      <div className="-mx-1 flex flex-col">
        {activity.map((va) => (
          <button
            key={va.channelId}
            type="button"
            className="flex items-center gap-1.5 rounded px-1 py-1 text-left transition-colors hover:bg-bg-surface"
            onClick={() => onJoin(va)}
            title={`Join ${va.channelName}`}
          >
            <SpeakerHighIcon
              size={14}
              weight="fill"
              className="shrink-0 text-success"
              aria-hidden="true"
            />
            <span className="truncate text-sm text-text">{va.channelName}</span>
            <span className="truncate text-sm text-text-subtle">
              in {va.serverName}
            </span>
            {va.isStreamingVideo && (
              <span className="ml-auto shrink-0 rounded bg-accent-subtle px-1 text-[10px] font-semibold text-accent">
                LIVE
              </span>
            )}
          </button>
        ))}
      </div>
    </ProfileSection>
  );
}

export function MutualServerList({
  servers,
  limit,
  onNavigate,
}: {
  servers: StoredServer[];
  limit?: number;
  onNavigate: (serverId: string) => void;
}) {
  if (servers.length === 0) return null;
  const shown = limit ? servers.slice(0, limit) : servers;
  return (
    <ProfileSection
      title={`${servers.length} mutual server${servers.length === 1 ? '' : 's'}`}
    >
      <div className="-mx-1 flex flex-col">
        {shown.map((s) => (
          <button
            key={s.id}
            type="button"
            className="flex items-center gap-2 rounded px-1 py-1 text-left transition-colors hover:bg-bg-surface"
            onClick={() => onNavigate(s.id)}
          >
            {s.iconUrl ? (
              <img
                src={resolveIconUrl(s.iconUrl)}
                alt=""
                className="h-5 w-5 shrink-0 rounded-full object-cover"
              />
            ) : (
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-bg-elevated text-[9px] font-medium text-text-muted">
                {s.name.charAt(0).toUpperCase()}
              </span>
            )}
            <span className="truncate text-sm text-text">{s.name}</span>
          </button>
        ))}
        {limit && servers.length > limit && (
          <span className="px-1 pt-0.5 text-xs text-text-subtle">
            and {servers.length - limit} more
          </span>
        )}
      </div>
    </ProfileSection>
  );
}

function ProfileCardSkeleton() {
  return (
    <div
      className="flex animate-pulse flex-col"
      role="status"
      aria-label="Loading profile"
    >
      <div className="aspect-[3/1] w-full rounded-t-lg bg-bg-surface" />
      <div className="-mt-10 px-4">
        <div className="h-16 w-16 rounded-full bg-bg-elevated ring-4 ring-bg-overlay" />
      </div>
      <div className="space-y-2 px-4 pt-3 pb-4">
        <div className="h-5 w-32 rounded bg-bg-surface" />
        <div className="h-3.5 w-24 rounded bg-bg-surface" />
        <div className="h-12 w-full rounded bg-bg-surface" />
        <div className="h-8 w-full rounded bg-bg-surface" />
      </div>
    </div>
  );
}
