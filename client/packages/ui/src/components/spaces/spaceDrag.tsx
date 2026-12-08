import {
  decryptSpaceAttachment,
  describeSpaceError,
  type SpaceEntry,
  SpaceEntryKind,
  SpaceErrorReason,
  SpaceRetention,
  spaceErrorInfo,
  uploadToSpace,
  useToastStore,
} from '@meza/core';
import { ShareFatIcon } from '@phosphor-icons/react';
import { useCallback, useState } from 'react';
import { useComposerDropStore } from '../../stores/composerDrops.ts';
import { jumpToMessage } from './showInChat.ts';

/**
 * Dragging Space entries between panes.
 *
 * A drag carries a custom type so drop targets can recognise it during
 * dragover (when data is unreadable); the entry itself is kept here, since
 * a drag never leaves this window.
 *
 * - Same Space: a move (folder targets in SpacePane).
 * - Another channel's Space: a copy. The file key is wrapped with the
 *   source channel's key, which the other channel's members don't hold, so
 *   the file is decrypted here and uploaded again under the target
 *   channel's key, as a manual download and re-upload would be.
 * - A chat: never posts on drop. In the same channel the entry becomes a
 *   draft share card (a reference, no copy); in another channel the
 *   decrypted file becomes a draft attachment. Both wait in that channel's
 *   composer for the user to send.
 */
export const SPACE_DRAG_TYPE = 'application/x-meza-space-entry';

export interface SpaceDrag {
  channelId: string;
  entry: SpaceEntry;
}

let current: SpaceDrag | null = null;

export function startSpaceDrag(
  e: React.DragEvent,
  channelId: string,
  entry: SpaceEntry,
) {
  current = { channelId, entry };
  e.dataTransfer.setData(SPACE_DRAG_TYPE, entry.id);
  e.dataTransfer.effectAllowed = 'copyMove';
}

export function endSpaceDrag() {
  current = null;
}

/** The Space entry being dragged, if this drag is one. */
export function spaceDragOf(e: React.DragEvent): SpaceDrag | null {
  return e.dataTransfer.types.includes(SPACE_DRAG_TYPE) ? current : null;
}

export function isSpaceFile(e: SpaceEntry) {
  return e.kind === SpaceEntryKind.FILE && !!e.attachment;
}

/** Decrypt a Space file on this device into a File named as shown. */
export async function spaceEntryToFile(drag: SpaceDrag): Promise<File> {
  const att = drag.entry.attachment;
  if (!att) throw new Error('Not a file');
  const blob = await decryptSpaceAttachment(drag.channelId, att);
  return new File([blob], drag.entry.name, { type: att.contentType });
}

/** Copy a file from another channel's Space into a folder of this one. */
export async function copyIntoSpace(
  drag: SpaceDrag,
  channelId: string,
  parentId: string,
): Promise<void> {
  const toast = useToastStore.getState().addToast;
  try {
    const file = await spaceEntryToFile(drag);
    await uploadToSpace({ channelId, parentId, file });
    toast(`Copied "${drag.entry.name}".`, 'info');
  } catch (err) {
    if (spaceErrorInfo(err).reason === SpaceErrorReason.DUPLICATE_NAME) {
      toast(`"${drag.entry.name}" is already in this folder.`, 'error');
    } else {
      toast(`${drag.entry.name}: ${describeSpaceError(err)}`, 'error');
    }
  }
}

type ChatDropKind = 'share' | 'posted' | 'attach';

function chatDropKind(drag: SpaceDrag, channelId: string): ChatDropKind {
  if (drag.channelId !== channelId) return 'attach';
  return drag.entry.retention === SpaceRetention.KEPT ? 'share' : 'posted';
}

const DROP_LABEL: Record<ChatDropKind, (name: string) => string> = {
  share: (n) => `Add "${n}" to your message`,
  posted: (n) => `"${n}" was posted here. Drop to jump to it`,
  attach: (n) => `Attach "${n}" to a message`,
};

/** Drop handling for a channel's chat; spread `props` on its container. */
export function useChatSpaceDrop(channelId: string) {
  const [over, setOver] = useState<{ depth: number; label: string } | null>(
    null,
  );

  const onDragEnter = useCallback(
    (e: React.DragEvent) => {
      const drag = spaceDragOf(e);
      if (!drag || !isSpaceFile(drag.entry)) return;
      const label = DROP_LABEL[chatDropKind(drag, channelId)](drag.entry.name);
      setOver((o) => ({ depth: (o?.depth ?? 0) + 1, label }));
    },
    [channelId],
  );
  const onDragLeave = useCallback((e: React.DragEvent) => {
    if (!spaceDragOf(e)) return;
    setOver((o) => (o && o.depth > 1 ? { ...o, depth: o.depth - 1 } : null));
  }, []);
  const onDragOver = useCallback((e: React.DragEvent) => {
    const drag = spaceDragOf(e);
    if (!drag || !isSpaceFile(drag.entry)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);
  const onDrop = useCallback(
    (e: React.DragEvent) => {
      const drag = spaceDragOf(e);
      setOver(null);
      if (!drag || !isSpaceFile(drag.entry)) return;
      e.preventDefault();
      e.stopPropagation();
      void dropOnChat(drag, channelId);
    },
    [channelId],
  );

  const overlay = over ? (
    <div className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-accent/70 bg-bg-base/85 animate-fade-in">
      <ShareFatIcon size={32} className="text-accent" aria-hidden="true" />
      <p className="max-w-xs text-center text-sm text-text">{over.label}</p>
    </div>
  ) : null;

  return {
    props: { onDragEnter, onDragLeave, onDragOver, onDrop },
    overlay,
  };
}

async function dropOnChat(drag: SpaceDrag, channelId: string) {
  const toast = useToastStore.getState().addToast;
  const { entry } = drag;
  try {
    switch (chatDropKind(drag, channelId)) {
      case 'share':
        // A draft: the composer sends it as a share card with the message.
        useComposerDropStore.getState().addRef(channelId, entry);
        return;
      case 'posted':
        if (entry.sourceMessageId)
          jumpToMessage(channelId, entry.sourceMessageId);
        return;
      case 'attach': {
        const file = await spaceEntryToFile(drag);
        useComposerDropStore.getState().addFiles(channelId, [file]);
        return;
      }
    }
  } catch (err) {
    toast(`${entry.name}: ${describeSpaceError(err)}`, 'error');
  }
}
