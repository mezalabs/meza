import { deleteChannelGroup, leaveServer, useChannelStore } from '@meza/core';
import * as Dialog from '@radix-ui/react-dialog';
import { type ReactNode, useState } from 'react';
import { useNavigationStore } from '../../stores/navigation.ts';
import { closeCategoryPanes, useTilingStore } from '../../stores/tiling.ts';

/** A confirmation for something that can't be undone. */
function DangerConfirm({
  title,
  children,
  confirm,
  busy,
  failure,
  run,
  onClose,
}: {
  title: string;
  children: ReactNode;
  /** The button's label, and while running. */
  confirm: [string, string];
  busy: boolean;
  failure: string;
  run: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog.Root open onOpenChange={(o) => !o && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl bg-bg-elevated p-6 shadow-lg animate-scale-in"
          onEscapeKeyDown={(e) => {
            if (busy) e.preventDefault();
          }}
        >
          <Dialog.Title className="text-lg font-semibold text-text">
            {title}
          </Dialog.Title>
          <Dialog.Description asChild>
            <p className="mt-3 text-sm text-text-muted">{children}</p>
          </Dialog.Description>
          {failure && <p className="mt-3 text-xs text-error">{failure}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={busy}
                className="rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text-muted hover:bg-bg-elevated hover:text-text disabled:opacity-50"
              >
                Cancel
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={busy}
              onClick={run}
              className="rounded-md bg-error px-4 py-2 text-sm font-medium text-white hover:bg-error/80 disabled:opacity-50"
            >
              {busy ? confirm[1] : confirm[0]}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function LeaveServerDialog({
  serverId,
  serverName,
  onClose,
}: {
  serverId: string;
  serverName: string;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  async function run() {
    setBusy(true);
    setFailure('');
    // Leaving drops the server's channels from the store; note them first.
    const channelIds = new Set(
      (useChannelStore.getState().byServer[serverId] ?? []).map((c) => c.id),
    );
    try {
      await leaveServer(serverId);
      // Nothing of the server is left to show.
      const tiling = useTilingStore.getState();
      for (const [paneId, content] of Object.entries(tiling.panes)) {
        if (
          ('serverId' in content && content.serverId === serverId) ||
          ('channelId' in content && channelIds.has(content.channelId ?? ''))
        )
          tiling.setPaneContent(paneId, { type: 'empty' });
      }
      if (useNavigationStore.getState().selectedServerId === serverId)
        useNavigationStore.getState().selectDMs();
      onClose();
    } catch (err) {
      setFailure(
        err instanceof Error ? err.message : 'Failed to leave the server',
      );
      setBusy(false);
    }
  }
  return (
    <DangerConfirm
      title="Leave Server"
      confirm={['Leave', 'Leaving...']}
      busy={busy}
      failure={failure}
      run={run}
      onClose={onClose}
    >
      Leave <strong className="text-text">{serverName}</strong>? You'll need a
      new invite to rejoin.
    </DangerConfirm>
  );
}

export function DeleteCategoryDialog({
  groupId,
  name,
  onClose,
}: {
  groupId: string;
  name: string;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  async function run() {
    setBusy(true);
    setFailure('');
    try {
      await deleteChannelGroup(groupId);
      closeCategoryPanes(groupId);
      onClose();
    } catch {
      setFailure('Failed to delete category');
      setBusy(false);
    }
  }
  return (
    <DangerConfirm
      title="Delete Category"
      confirm={['Delete', 'Deleting...']}
      busy={busy}
      failure={failure}
      run={run}
      onClose={onClose}
    >
      Delete <strong className="text-text">{name}</strong>? Its channels stay,
      moved out of any category. This can't be undone.
    </DangerConfirm>
  );
}
