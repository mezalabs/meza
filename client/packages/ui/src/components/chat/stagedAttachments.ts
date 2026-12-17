// Attachments staged in a composer belong to the channel they were staged
// in. A pane that switches channels keeps its composer mounted, so without
// this a file staged in #general would still be staged, and sent, in the
// next channel the pane shows. Kept free of React so the rule is tested.

/** Anything staged, tagged with the channel it was staged in. */
export interface Tagged {
  channelId: string;
}

/** What may show in, and be sent to, `channelId`'s composer. */
export function stagedIn<T extends Tagged>(
  items: readonly T[],
  channelId: string,
): T[] {
  return items.filter((i) => i.channelId === channelId);
}

/**
 * Files and Space refs set aside for a channel the composer left, until it
 * shows that channel again. Files are kept without their preview URL: a
 * preview is only alive while a composer shows it, so none leaks.
 */
export interface Stashed<F, R> {
  files: F[];
  refs: R[];
}

export class StagedStash<F extends { id: string }, R extends { id: string }> {
  private byChannel = new Map<string, Stashed<F, R>>();

  /** Set aside what `channelId` had staged; nothing staged clears it. */
  put(channelId: string, staged: Stashed<F, R>) {
    if (staged.files.length === 0 && staged.refs.length === 0)
      this.byChannel.delete(channelId);
    else this.byChannel.set(channelId, staged);
  }

  /** Take back what `channelId` had staged, leaving nothing behind. */
  take(channelId: string): Stashed<F, R> {
    const staged = this.byChannel.get(channelId) ?? { files: [], refs: [] };
    this.byChannel.delete(channelId);
    return staged;
  }

  /**
   * A send finished for `channelId`, possibly after the composer moved on
   * and set its files aside: those went out and mustn't come back.
   */
  dropSent(channelId: string, fileIds: Set<string>, refIds: Set<string>) {
    const staged = this.byChannel.get(channelId);
    if (!staged) return;
    this.put(channelId, {
      files: staged.files.filter((f) => !fileIds.has(f.id)),
      refs: staged.refs.filter((r) => !refIds.has(r.id)),
    });
  }

  has(channelId: string): boolean {
    return this.byChannel.has(channelId);
  }
}
