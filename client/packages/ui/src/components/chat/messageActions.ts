/**
 * Which actions a message offers the viewer. Mirrors the server's checks in
 * server/cmd/chat (PinMessage, UnpinMessage, DeleteMessage): the author may
 * always pin and delete their own message; anyone in a DM may pin; in a
 * server, someone else's message needs MANAGE_MESSAGES in that channel, with
 * channel overrides applied.
 */
export interface MessageActionInput {
  isOwn: boolean;
  /** A system message (joins, pins and the like), not one a person wrote. */
  isSystem: boolean;
  /** False when the content can't be read in full, so an edit would lose some. */
  isEditable?: boolean;
  /** False in DMs and group DMs, which have no roles. */
  inServer: boolean;
  /** MANAGE_MESSAGES in this channel, as the server resolves it. */
  canManageMessages: boolean;
}

export interface MessageActions {
  canEdit: boolean;
  canPin: boolean;
  canDelete: boolean;
  canReport: boolean;
}

export function messageActions({
  isOwn,
  isSystem,
  isEditable = true,
  inServer,
  canManageMessages,
}: MessageActionInput): MessageActions {
  const moderates = inServer && canManageMessages;
  return {
    canEdit: isOwn && !isSystem && isEditable,
    canPin: isOwn || !inServer || moderates,
    canDelete: isOwn || moderates,
    canReport: !isOwn && !isSystem,
  };
}
