import {
  getDMDisplayName,
  Permissions,
  useAuthStore,
  useChannelStore,
  useDMStore,
  useToastStore,
} from '@meza/core';
import { ProhibitIcon } from '@phosphor-icons/react';
import { useChannelPermission } from '../../hooks/useChannelPermission.ts';
import { useFileDrop } from '../../hooks/useFileDrop.ts';
import {
  chatDropBlockReason,
  chatDropLabel,
  skippedNotices,
} from '../../utils/fileDrop.ts';

interface ChatFileDropOptions {
  channelId: string;
  serverId?: string;
  /** The channel key is held, so the composer is shown. */
  keysAvailable: boolean;
  encryptionReady: boolean;
  historical: boolean;
  /** This pane's composer's addFiles, while it is mounted. */
  addFilesRef: React.MutableRefObject<((files: File[]) => void) | null>;
}

/**
 * Files dragged from the desktop or a file manager onto a channel or DM.
 * They become drafts in this chat's composer, as if picked with the
 * paperclip, and nothing is sent until the user sends. Spread `props` on
 * the chat's container (it must be `relative`), render `overlay`, and pass
 * `dropLabel` to the composer, which shows itself as the drop target.
 */
export function useChatFileDrop({
  channelId,
  serverId,
  keysAvailable,
  encryptionReady,
  historical,
  addFilesRef,
}: ChatFileDropOptions) {
  const resolvedServerId = useChannelStore(
    (s) => serverId || s.channelToServer[channelId],
  );
  const channelName = useChannelStore((s) =>
    resolvedServerId
      ? s.byServer[resolvedServerId]?.find((c) => c.id === channelId)?.name
      : undefined,
  );
  const currentUserId = useAuthStore((s) => s.user?.id);
  const dmName = useDMStore((s) => {
    if (resolvedServerId) return undefined;
    const dm = s.dmChannels.find((d) => d.channel?.id === channelId);
    return dm ? getDMDisplayName(dm, currentUserId ?? '') : undefined;
  });
  // As the server checks them: in server channels only, not in DMs.
  const maySend = useChannelPermission(
    resolvedServerId,
    channelId,
    currentUserId,
    Permissions.SEND_MESSAGES,
    true,
  );
  const mayAttach = useChannelPermission(
    resolvedServerId,
    channelId,
    currentUserId,
    Permissions.ATTACH_FILES,
    true,
  );
  const blockedReason = chatDropBlockReason({
    maySend,
    mayAttach,
    keysAvailable,
    encryptionReady,
    historical,
  });

  const { active, props } = useFileDrop({
    blockedReason,
    onDrop: (dropped) => {
      // The composer applies the size and count limits, and says what it
      // left out; what never reached it is reported here.
      const toast = useToastStore.getState().addToast;
      if (dropped.files.length > 0) {
        const addFiles = addFilesRef.current;
        if (addFiles) addFiles(dropped.files);
        else toast('The message box isn’t ready yet. Try again.', 'error');
      }
      for (const notice of skippedNotices(
        { tooLarge: [], overLimit: 0 },
        dropped,
      ))
        toast(notice, 'warning');
    },
  });

  // A chat that takes the files lights up its composer (see `dropLabel`);
  // one that refuses them says why over the whole chat.
  const overlay =
    active && blockedReason ? (
      <div
        className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-error/70 bg-bg-base/85 animate-fade-in"
        data-testid="chat-file-drop-overlay"
      >
        <ProhibitIcon size={32} className="text-error" aria-hidden="true" />
        <p className="max-w-xs text-center text-sm text-text">
          {blockedReason}
        </p>
      </div>
    ) : null;

  /** Set while files dragged over the chat would be taken: where they go. */
  const dropLabel =
    active && !blockedReason ? chatDropLabel({ channelName, dmName }) : null;

  return { props, overlay, dropLabel };
}
