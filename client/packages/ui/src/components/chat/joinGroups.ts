import { type MessageState, MessageType } from '@meza/core';

type Message = MessageState['byChannel'][string][number];

/** 30 minutes in seconds — join messages within this window are grouped. */
const JOIN_GROUP_WINDOW_SECS = 30 * 60;

function parseJoinUserId(raw: Uint8Array): string | null {
  try {
    const obj = JSON.parse(new TextDecoder().decode(raw));
    return typeof obj?.user_id === 'string' ? obj.user_id : null;
  } catch {
    return null;
  }
}

/**
 * Groups consecutive MEMBER_JOIN messages within 30 minutes of each other.
 * Returns a map from the first message ID in each group to the list of user IDs,
 * and a set of message IDs that should be hidden (absorbed into a group).
 *
 * A group doesn't run past `lastReadId`, the last message read before opening
 * the channel: the "New Activity" line goes right after it, so the next
 * message needs a row of its own.
 */
export function groupJoinMessages(
  messages: Message[],
  lastReadId?: string,
): {
  joinGroups: Map<
    string,
    { userIds: string[]; lastCreatedAt: Message['createdAt'] }
  >;
  hiddenIds: Set<string>;
} {
  const joinGroups = new Map<
    string,
    { userIds: string[]; lastCreatedAt: Message['createdAt'] }
  >();
  const hiddenIds = new Set<string>();

  let groupStartIdx = -1;

  for (let i = 0; i <= messages.length; i++) {
    const msg = messages[i];
    const isJoin = msg?.type === MessageType.MEMBER_JOIN;

    // Check if this join is within 30 min of the previous message in the group
    let withinWindow = false;
    if (isJoin && groupStartIdx >= 0 && messages[i - 1]?.id !== lastReadId) {
      const prevMsg = messages[i - 1];
      const prevSecs = prevMsg?.createdAt
        ? Number(prevMsg.createdAt.seconds)
        : 0;
      const curSecs = msg.createdAt ? Number(msg.createdAt.seconds) : 0;
      withinWindow = Math.abs(curSecs - prevSecs) <= JOIN_GROUP_WINDOW_SECS;
    }

    if (isJoin && (groupStartIdx < 0 || withinWindow)) {
      // Start or continue a group
      if (groupStartIdx < 0) groupStartIdx = i;
    } else {
      // End current group (if any)
      if (groupStartIdx >= 0) {
        const groupEnd = i; // exclusive
        const groupSize = groupEnd - groupStartIdx;
        if (groupSize >= 2) {
          const firstMsg = messages[groupStartIdx];
          const userIds: string[] = [];
          let lastCreatedAt = firstMsg.createdAt;
          for (let j = groupStartIdx; j < groupEnd; j++) {
            const uid = parseJoinUserId(messages[j].encryptedContent);
            if (uid) userIds.push(uid);
            if (j > groupStartIdx) {
              hiddenIds.add(messages[j].id);
            }
            lastCreatedAt = messages[j].createdAt;
          }
          if (userIds.length >= 2) {
            joinGroups.set(firstMsg.id, { userIds, lastCreatedAt });
          }
        }
        groupStartIdx = -1;
      }
      // If current message is a join (but didn't continue), start new group
      if (isJoin) {
        groupStartIdx = i;
      }
    }
  }

  return { joinGroups, hiddenIds };
}
