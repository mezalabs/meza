import {
  addReaction,
  removeReaction,
  useAuthStore,
  useReactionStore,
} from '@meza/core';

/** Adds or removes the viewer's reaction, at once, undone if refused. */
export function toggleReaction(
  channelId: string,
  messageId: string,
  emoji: string,
  mine: boolean,
) {
  const userId = useAuthStore.getState().user?.id;
  if (!userId) return;
  const store = useReactionStore.getState();
  if (mine) {
    store.removeReaction(messageId, emoji, userId, true);
    removeReaction(channelId, messageId, emoji).catch(() =>
      useReactionStore.getState().addReaction(messageId, emoji, userId, true),
    );
  } else {
    store.addReaction(messageId, emoji, userId, true);
    addReaction(channelId, messageId, emoji).catch(() =>
      useReactionStore
        .getState()
        .removeReaction(messageId, emoji, userId, true),
    );
  }
}
