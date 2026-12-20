import { useGatewayStore } from '../store/gateway.ts';
import { useMessageStore } from '../store/messages.ts';

/**
 * Which channels' latest page this tab fetched during the current gateway
 * connection. While the connection lasts, gateway events (new, edited and
 * deleted messages, reactions, embeds) keep those windows current, so going
 * back to such a channel needs no refetch: what is in the store is what the
 * server would send.
 *
 * Anything that could have let an event slip past clears every record: the
 * socket leaving the connected state, and each READY (a fetch that started
 * between the socket opening and READY may predate the subscription).
 * The windows themselves are marked too (markGaps): they may now have a hole.
 * Memory only; nothing here is persisted.
 */

let epoch = 0;
const fresh = new Set<string>();

function forgetAll(): void {
  epoch++;
  fresh.clear();
  useMessageStore.getState().markGaps();
}

/** Called by the gateway on every READY. */
export function onGatewayReady(): void {
  forgetAll();
}

useGatewayStore.subscribe((state, previous) => {
  if (state.status !== previous.status) forgetAll();
});

/**
 * Start a fetch of a channel's latest page. Call the returned function once
 * the page is in the store; it records the channel as fresh only if the
 * connection stayed up the whole time.
 */
export function beginLatestFetch(channelId: string): () => void {
  const startEpoch = epoch;
  const connected = useGatewayStore.getState().status === 'connected';
  return () => {
    if (connected && startEpoch === epoch) fresh.add(channelId);
  };
}

/**
 * Whether a channel's window can be shown as it is, without fetching the
 * latest page again: it was fetched during this connection, the socket is
 * still connected, and the window still runs to the present.
 */
export function isLatestFresh(channelId: string): boolean {
  if (!fresh.has(channelId)) return false;
  if (useGatewayStore.getState().status !== 'connected') return false;
  const store = useMessageStore.getState();
  return (
    channelId in store.byChannel &&
    (store.viewMode[channelId] ?? 'live') === 'live' &&
    !store.hasMoreAfter[channelId] &&
    !store.error[channelId]
  );
}

/** Forget one channel (e.g. its messages could not all be applied). */
export function markStale(channelId: string): void {
  fresh.delete(channelId);
}
