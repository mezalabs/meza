import { deleteMessage, useSpaceStore } from '@meza/core';
import * as Dialog from '@radix-ui/react-dialog';
import { useRef, useState } from 'react';
import { type Focusable, focusFirstConnected } from './messageFocus.ts';

interface DeleteMessageDialogProps {
  channelId: string;
  messageId: string;
  /** The message carries files; a channel Space may have filed them. */
  hasAttachments?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Where focus goes back to when the dialog closes without deleting, first
   * connected one wins. The dialog is controlled, with no Radix Trigger to
   * return to, so without this focus falls to <body>.
   */
  returnFocusTo: () => readonly (Focusable | null | undefined)[];
  /**
   * Read when Delete is pressed, while the message is still on screen: where
   * focus goes once it is gone. Falls back to returnFocusTo when the delete
   * fails or this element is gone too.
   */
  focusAfterDelete: () => Focusable | null;
}

export function DeleteMessageDialog({
  channelId,
  messageId,
  hasAttachments = false,
  open,
  onOpenChange,
  returnFocusTo,
  focusAfterDelete,
}: DeleteMessageDialogProps) {
  const spaceOn = useSpaceStore(
    (s) => !!s.byChannel[channelId]?.space?.enabled,
  );
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState('');
  // Set while a delete is confirmed: the successor focus target for the close.
  const afterDeleteRef = useRef<Focusable | null>(null);

  const guardedOpenChange = (next: boolean) => {
    if (!next && isDeleting) return;
    onOpenChange(next);
  };

  async function handleDelete() {
    setIsDeleting(true);
    setError('');
    // The gateway's delete event can unmount this message, and the dialog
    // with it, before the request even resolves: pick the successor now.
    afterDeleteRef.current = focusAfterDelete();
    try {
      await deleteMessage(channelId, messageId);
      onOpenChange(false);
    } catch {
      afterDeleteRef.current = null;
      setError('Failed to delete message');
    } finally {
      setIsDeleting(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={guardedOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-50 w-full max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-xl bg-bg-elevated p-6 shadow-lg animate-scale-in"
          onEscapeKeyDown={(e) => {
            if (isDeleting) e.preventDefault();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const afterDelete = afterDeleteRef.current;
            afterDeleteRef.current = null;
            focusFirstConnected([afterDelete, ...returnFocusTo()]);
          }}
        >
          <Dialog.Title className="text-lg font-semibold text-text">
            Delete Message
          </Dialog.Title>
          <p className="mt-2 text-sm text-text-muted">
            Are you sure you want to delete this message? This action cannot be
            undone.
          </p>
          {hasAttachments && spaceOn && (
            <p
              className="mt-2 text-sm text-text-muted"
              data-testid="delete-space-note"
            >
              Its files are removed from this channel's Space /uploads. Any copy
              already filed into a Space folder will remain there.
            </p>
          )}

          {error && <p className="mt-2 text-xs text-error">{error}</p>}

          <div className="mt-4 flex justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={isDeleting}
                className="rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text-muted hover:bg-bg-elevated hover:text-text disabled:opacity-50"
              >
                Cancel
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={isDeleting}
              onClick={handleDelete}
              className="rounded-md bg-error px-4 py-2 text-sm font-medium text-white hover:bg-error/80 disabled:opacity-50"
            >
              {isDeleting ? 'Deleting...' : 'Delete'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
