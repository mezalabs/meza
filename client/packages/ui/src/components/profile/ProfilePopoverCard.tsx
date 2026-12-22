import {
  ChatCircleIcon,
  PencilSimpleIcon,
  UserIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import { type ReactNode, useCallback, useState } from 'react';
import { claimTouch } from '../../hooks/useLongPress.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { openProfileEditor, openProfilePane } from '../../stores/tiling.ts';
import { openDM } from '../chat/UserMenu.tsx';
import { FriendActionButtons, profileButton } from './ProfileActions.tsx';
import {
  MutualServerList,
  ProfileCardBody,
  VoiceActivityList,
} from './ProfileCard.tsx';
import { useFriendActions } from './useFriendActions.ts';
import { useProfile, useProfileExtras } from './useProfileData.ts';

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

function ProfileCardContent({
  userId,
  serverId,
  onClose,
}: {
  userId: string;
  serverId?: string;
  onClose: () => void;
}) {
  const { profile, problem, retry } = useProfile(userId);
  const { isOwn, isBlocked, voiceActivity, mutualServers } =
    useProfileExtras(userId);

  if (!profile) {
    if (problem) {
      return (
        <div className="flex flex-col items-center gap-3 px-4 py-8 text-sm text-text-muted">
          <span>
            {problem === 'not-found'
              ? 'This account doesn’t exist anymore.'
              : 'Couldn’t load this profile.'}
          </span>
          {problem === 'error' && (
            <button
              type="button"
              className={profileButton.neutral}
              onClick={retry}
            >
              Try again
            </button>
          )}
        </div>
      );
    }
    return <ProfileCardSkeleton />;
  }

  return (
    <div data-testid="profile-card">
      <ProfileCardBody profile={profile} userId={userId} serverId={serverId}>
        <VoiceActivityList activity={voiceActivity} onLeave={onClose} />
        {!isOwn && (
          <MutualServerList
            servers={mutualServers}
            limit={3}
            onLeave={onClose}
          />
        )}
        <CardActions
          userId={userId}
          serverId={serverId}
          isOwnProfile={isOwn}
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
  isOwnProfile,
  isBlocked,
  onClose,
}: {
  userId: string;
  serverId?: string;
  isOwnProfile: boolean;
  isBlocked: boolean;
  onClose: () => void;
}) {
  const friend = useFriendActions(userId);
  const viewProfile = (
    <button
      type="button"
      className={profileButton.neutral}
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
          className={`${profileButton.primary} flex-1`}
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
            className={`${profileButton.primary} flex-1`}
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
