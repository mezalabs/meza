import { createClient } from '@connectrpc/connect';
import { ChatService } from '@meza/gen/meza/v1/chat_pb.ts';
import type { Message } from '@meza/gen/meza/v1/models_pb.ts';
import { transport } from '../api/client.ts';
import { decryptForIndex } from '../crypto/decrypt-store.ts';
import { parseMessageContent } from '../crypto/messages.ts';
import { useChannelStore } from '../store/channels.ts';
import { useDMStore } from '../store/dms.ts';
import { useFederationStore } from '../store/federation.ts';
import {
  addSearchMessages,
  clearSearchChannels,
  getNewestIndexed,
  initSearchChannel,
  reconcileSearchReady,
  reconcileSearchServer,
  removeSearchMessages,
  setNewestIndexed,
  terminateSearchWorker,
} from './search-service.ts';
import type { IndexableMessage, IndexServerId } from './types.ts';

const chatClient = createClient(ChatService, transport);

/** Messages per backfill page, and pages per backfill run (the cap). */
export const BACKFILL_PAGE_SIZE = 100;
export const BACKFILL_MAX_PAGES = 30;

/** Channels currently being backfilled (prevents duplicate runs). */
const backfilling = new Set<string>();

/** Abort controllers for in-progress backfills. */
const backfillControllers = new Map<string, AbortController>();

/** Channels whose backfill completed this session. */
const backfilled = new Set<string>();

/** Request persistent storage once per session (Safari eviction mitigation). */
let persistenceRequested = false;
function requestPersistence(): void {
  if (persistenceRequested) return;
  persistenceRequested = true;
  navigator.storage?.persist?.().catch(() => {});
}

const logged = new Set<string>();
/** Report an indexing failure once per distinct message per session. */
function logSearchError(what: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  if (logged.has(`${what}:${message}`)) return;
  logged.add(`${what}:${message}`);
  console.error(`[Search] ${what} failed:`, err);
}

/** Run a worker call, logging failure. No-op where workers don't exist. */
function inBackground(what: string, run: () => Promise<unknown>): void {
  if (typeof Worker === 'undefined') return; // tests, SSR
  try {
    run().catch((err) => logSearchError(what, err));
  } catch (err) {
    logSearchError(what, err);
  }
}

/**
 * The channel's server from the stores: '' for a DM or group DM, null when
 * neither store has it yet.
 */
export function serverIdOf(channelId: string): IndexServerId {
  for (const [serverId, channels] of Object.entries(
    useChannelStore.getState().byServer,
  )) {
    if (channels.some((ch) => ch.id === channelId)) return serverId;
  }
  if (useDMStore.getState().dmChannels.some((d) => d.channel?.id === channelId))
    return '';
  return null;
}

/**
 * Convert a decrypted Message to an IndexableMessage.
 * Returns null if the message is still encrypted (keyVersion > 0) or has no text.
 */
export function toIndexable(
  channelId: string,
  msg: Message,
): IndexableMessage | null {
  if (!msg.encryptedContent || msg.encryptedContent.length === 0) return null;
  if (msg.keyVersion > 0) return null;

  const parsed = parseMessageContent(msg.encryptedContent);
  if (!parsed.text) return null;

  return {
    id: msg.id,
    channelId,
    authorId: msg.authorId,
    content: parsed.text,
    createdAt: msg.createdAt
      ? Number(msg.createdAt.seconds) * 1000
      : Date.now(),
    hasAttachment: (msg.attachments?.length ?? 0) > 0,
    hasMention:
      (msg.mentionedUserIds?.length ?? 0) > 0 || !!msg.mentionEveryone,
  };
}

/**
 * Convert a batch of messages to IndexableMessage[].
 */
export function toBatch(
  channelId: string,
  msgs: readonly Message[],
): IndexableMessage[] {
  const batch: IndexableMessage[] = [];
  for (const msg of msgs) {
    const indexable = toIndexable(channelId, msg);
    if (indexable) batch.push(indexable);
  }
  return batch;
}

/**
 * Index a single message arriving from the gateway in real-time.
 * Safe to call for every incoming message — no-ops if content can't be read.
 */
export function indexIncomingMessage(channelId: string, msg: Message): void {
  indexIncomingMessages(channelId, [msg]);
}

/**
 * Index a batch of messages at once (avoids per-message postMessage overhead).
 * Used after bulk decryption.
 */
export function indexIncomingMessages(
  channelId: string,
  msgs: Message[],
): void {
  const batch = toBatch(channelId, msgs);
  if (batch.length === 0) return;
  inBackground('indexing', () =>
    addSearchMessages(channelId, batch, serverIdOf(channelId)),
  );
}

/**
 * Of one page of history, the messages a backfill still needs: those newer
 * than `stopAt`, the newest message an earlier backfill reached.
 * `reachedStop` says whether the page got back to it.
 */
export function pageToIndex<T extends { id: string }>(
  page: readonly T[],
  stopAt: string | null,
): { fresh: T[]; reachedStop: boolean } {
  if (!stopAt) return { fresh: [...page], reachedStop: false };
  // Message IDs are ULIDs: equal-length strings that sort by time.
  const fresh = page.filter((m) => m.id > stopAt);
  return { fresh, reachedStop: fresh.length < page.length };
}

/**
 * Index a channel's history: decrypt each page of history through the
 * crypto module and add it to the channel's persisted index.
 *
 * The first run indexes up to BACKFILL_MAX_PAGES pages back from the newest
 * message and records the newest one. A later run (another session) pages
 * back only until it reaches that record, so a channel isn't re-fetched on
 * every open; the cap still bounds each run. A run that can't decrypt (keys
 * not there yet) records nothing and is tried again on the next open.
 */
export async function backfillChannel(
  channelId: string,
  serverId: IndexServerId = serverIdOf(channelId),
): Promise<void> {
  if (backfilling.has(channelId) || backfilled.has(channelId)) return;
  if (typeof Worker === 'undefined') return;

  backfilling.add(channelId);
  const ac = new AbortController();
  backfillControllers.set(channelId, ac);
  requestPersistence();

  try {
    // Mounts the channel's index (opening it is the user's say-so).
    await initSearchChannel(channelId, serverId);
    const stopAt = await getNewestIndexed(channelId);

    let before = '';
    let newest: string | null = null;
    let complete = true;

    for (let page = 0; page < BACKFILL_MAX_PAGES; page++) {
      if (ac.signal.aborted) break;

      const res = await chatClient.getMessages({
        channelId,
        before,
        after: '',
        around: '',
        limit: BACKFILL_PAGE_SIZE,
      });

      if (ac.signal.aborted || res.messages.length === 0) break;
      // Pages come oldest first (the server reverses to ascending order).
      const oldest = res.messages[0].id;
      newest ??= res.messages[res.messages.length - 1].id;

      const { fresh, reachedStop } = pageToIndex(res.messages, stopAt);
      const decrypted = await decryptForIndex(channelId, fresh);
      if (ac.signal.aborted) break;
      const batch = toBatch(channelId, decrypted.messages);
      if (batch.length > 0) await addSearchMessages(channelId, batch, serverId);
      if (!decrypted.complete) {
        complete = false;
        break;
      }

      if (reachedStop || !res.hasMore) break;
      // The next page is the one before this page's oldest message
      before = oldest;
    }

    if (!ac.signal.aborted && complete) {
      if (newest && newest !== stopAt)
        await setNewestIndexed(channelId, newest);
      backfilled.add(channelId);
    }
  } finally {
    if (backfillControllers.get(channelId) === ac) {
      backfilling.delete(channelId);
      backfillControllers.delete(channelId);
    }
  }
}

/** Cancel an in-progress backfill for a channel. */
export function cancelBackfill(channelId: string): void {
  backfillControllers.get(channelId)?.abort();
}

// --- Clearing: the index must not outlive access to a channel ---

/** Remove deleted messages from a channel's index, on disk too. */
export function forgetSearchMessages(
  channelId: string,
  messageIds: readonly string[],
): void {
  if (messageIds.length === 0) return;
  inBackground('removing', () =>
    removeSearchMessages(channelId, [...messageIds]),
  );
}

/** Delete channels' indexes (access lost: removed, deleted). */
export function forgetSearchChannels(channelIds: Iterable<string>): void {
  const ids = [...channelIds];
  if (ids.length === 0) return;
  for (const id of ids) {
    cancelBackfill(id);
    backfilled.delete(id);
  }
  inBackground('clearing', () => clearSearchChannels(ids));
}

/**
 * Delete every index of a server the user is no longer in: the channels the
 * store had, and any other index recorded under the server.
 */
export function forgetSearchServer(
  serverId: string,
  channelIds: Iterable<string>,
): void {
  forgetSearchChannels(channelIds);
  inBackground('clearing', () => reconcileSearchServer(serverId, []));
}

/**
 * The server listed the channels of `serverId` this user can see
 * (`ViewChannel` resolved): delete the indexes of its channels that it
 * no longer lists, e.g. after a role or override change.
 */
export function reconcileSearchForServer(
  serverId: string,
  visibleChannelIds: readonly string[],
): void {
  inBackground('reconciling', () =>
    reconcileSearchServer(serverId, [...visibleChannelIds]),
  );
}

/**
 * READY lists every channel the home server routes to this user. Delete the
 * indexes of channels it no longer lists: access lost while the app was
 * closed. Federated servers' channels aren't in READY and are kept.
 */
export function reconcileSearchAfterReady(
  readyChannelIds: readonly string[],
): void {
  const federated = Object.keys(useFederationStore.getState().serverIndex);
  inBackground('reconciling', () =>
    reconcileSearchReady([...readyChannelIds], federated),
  );
}

/**
 * Stop indexing for this login: cancel backfills and end the worker. The
 * persisted indexes are erased with the login (store/auth.ts).
 */
export function detachSearchState() {
  // Cancel all in-progress backfills
  for (const ac of backfillControllers.values()) {
    ac.abort();
  }
  backfillControllers.clear();
  terminateSearchWorker();
  backfilling.clear();
  backfilled.clear();
}
