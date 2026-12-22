import { CheckIcon, UserPlusIcon, XIcon } from '@phosphor-icons/react';
import type { FriendAction, useFriendActions } from './useFriendActions.ts';

type FriendState = ReturnType<typeof useFriendActions>;

const base =
  'inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50';

/** The buttons on a profile, card and full view alike. */
export const profileButton = {
  primary: `${base} bg-accent text-black hover:bg-accent-hover`,
  neutral: `${base} bg-bg-surface text-text hover:bg-bg-elevated`,
  quiet: `${base} bg-bg-surface text-text-muted hover:bg-bg-elevated hover:text-text`,
  positive: `${base} bg-success text-black hover:bg-success/80`,
};

const PENDING: Record<FriendAction, string> = {
  add: 'Sending…',
  cancel: 'Cancelling…',
  accept: 'Accepting…',
  decline: 'Declining…',
  remove: 'Removing…',
};

/**
 * The friend button for each relationship: Add, Request sent (cancel),
 * Accept and Decline, or Friends (remove). `compact` drops Remove, which
 * the card leaves to the full profile and the menu.
 */
export function FriendActionButtons({
  relationship,
  busy,
  run,
  compact = false,
}: FriendState & { compact?: boolean }) {
  const label = (action: FriendAction, idle: string) =>
    busy === action ? PENDING[action] : idle;
  switch (relationship) {
    case 'none':
      return (
        <button
          type="button"
          className={profileButton.neutral}
          disabled={!!busy}
          onClick={() => run('add')}
        >
          <UserPlusIcon size={16} aria-hidden="true" />
          {label('add', 'Add friend')}
        </button>
      );
    case 'outgoing':
      return (
        <button
          type="button"
          className={profileButton.neutral}
          disabled={!!busy}
          onClick={() => run('cancel')}
          title="Cancel the friend request"
        >
          {label('cancel', 'Request sent')}
        </button>
      );
    case 'incoming':
      return (
        <>
          <button
            type="button"
            className={profileButton.positive}
            disabled={!!busy}
            onClick={() => run('accept')}
          >
            <CheckIcon size={16} aria-hidden="true" />
            {label('accept', 'Accept')}
          </button>
          <button
            type="button"
            className={profileButton.neutral}
            disabled={!!busy}
            onClick={() => run('decline')}
            aria-label="Decline friend request"
          >
            <XIcon size={16} aria-hidden="true" />
            {busy === 'decline' ? PENDING.decline : compact ? null : 'Decline'}
          </button>
        </>
      );
    case 'friends':
      if (compact) return null;
      return (
        <button
          type="button"
          className={`${profileButton.neutral} hover:text-error`}
          disabled={!!busy}
          onClick={() => run('remove')}
          title="Remove friend"
        >
          {label('remove', 'Remove friend')}
        </button>
      );
  }
}
