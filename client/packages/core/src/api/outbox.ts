/**
 * Sending text messages without losing them.
 *
 * The composer clears as soon as a message is entered, so from then on the
 * outbox holds its text: until the server has it, or the person discards it.
 * A failed one stays there, with its channel, reply and mentions, to be sent
 * again or copied.
 *
 * An attempt can fail without saying whether the server stored the message (a
 * timeout, a dropped connection, a server error). Every attempt carries the
 * message's nonce, so a server that deduplicates sends answers a repeat with
 * the message it stored: Retry just sends again. An older server would post
 * it twice, so against one Retry first looks for it among the channel's
 * messages. Either way, unanswered attempts keep their ciphertext, which is
 * unique: if a message with it turns up over the gateway or in a fetched
 * page, the message was sent and leaves the outbox.
 */

import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { ChatService } from '@meza/gen/meza/v1/chat_pb.ts';
import type { Message } from '@meza/gen/meza/v1/models_pb.ts';
import {
  buildMessageContent,
  encryptMessage,
  fetchAndCacheChannelKeys,
  hasChannelKey,
} from '../crypto/index.ts';
import { findChannel, useChannelStore } from '../store/channels.ts';
import { useGatewayStore } from '../store/gateway.ts';
import { useMessageStore } from '../store/messages.ts';
import { type OutgoingMessage, useOutboxStore } from '../store/outbox.ts';
import { useToastStore } from '../store/toasts.ts';
import type { MessageMentions } from '../utils/mentions.ts';
import { newestMessageId } from '../utils/message-paging.ts';
import { isElectron } from '../utils/platform.ts';
import { postMessage } from './chat.ts';
import { transport } from './client.ts';
import { REFUSED } from './refused.ts';

const chatClient = createClient(ChatService, transport);

/** An attempt without an answer for this long has failed. */
export const SEND_TIMEOUT_MS = 20_000;
/** A message not sent after this long shows as "Sending…". */
export const SEND_SLOW_MS = 3_000;

class SendError extends Error {}

const entry = (id: string): OutgoingMessage | undefined =>
  useOutboxStore.getState().messages.find((m) => m.id === id);

/** Take over a message the composer lets go of. Send it with deliverText. */
export function queueText(message: {
  channelId: string;
  text: string;
  mentions: MessageMentions;
  replyTo: Message | null;
}): string {
  const id = crypto.randomUUID();
  useOutboxStore.getState().add({
    ...message,
    id,
    status: 'sending',
    visible: false,
    error: '',
    canRetry: true,
    unanswered: [],
    after: '',
  });
  setTimeout(
    () => useOutboxStore.getState().patch(id, { visible: true }),
    SEND_SLOW_MS,
  );
  return id;
}

/**
 * Send a queued message. Resolves once it was sent or has failed; it never
 * rejects, as a failure shows on the message itself.
 */
export async function deliverText(id: string): Promise<void> {
  if (!entry(id)) return;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new SendError('The server took too long to answer.'));
      abort.abort();
    }, SEND_TIMEOUT_MS);
  });
  try {
    // Raced rather than only aborted: fetching a key has no signal.
    await Promise.race([attempt(id, abort.signal), timeout]);
    useOutboxStore.getState().remove(id);
  } catch (err) {
    // Gone when it turned out to be sent, or at sign-out.
    const message = entry(id);
    if (!message) return;
    useOutboxStore
      .getState()
      .patch(id, { status: 'failed', visible: true, ...describe(err) });
    notifyElsewhere(message.channelId);
  } finally {
    clearTimeout(timer);
  }
}

/** Say so when the message's channel isn't on screen to show it. */
function notifyElsewhere(channelId: string) {
  if (useGatewayStore.getState().viewedChannelIds[channelId]) return;
  const name = findChannel(useChannelStore.getState(), channelId)?.name;
  useToastStore
    .getState()
    .addToast(
      `Your message ${name ? `in #${name}` : 'in another conversation'} wasn’t sent. It’s still there to send again.`,
      'error',
    );
}

let retries: Promise<void> = Promise.resolve();

/** Send a failed message again. Several go in the order they were asked for. */
export function retryText(id: string): Promise<void> {
  if (entry(id)?.status !== 'failed') return Promise.resolve();
  useOutboxStore.getState().patch(id, { status: 'sending', error: '' });
  retries = retries.then(() => deliverText(id));
  return retries;
}

/** The message is gone from the outbox, or its time is up: send nothing. */
const over = (id: string, signal: AbortSignal) => signal.aborted || !entry(id);

async function attempt(id: string, signal: AbortSignal): Promise<void> {
  const message = entry(id);
  if (!message) return;
  const { channelId, text, mentions, replyTo } = message;
  const { patch } = useOutboxStore.getState();
  const plaintext = buildMessageContent(text);

  if (message.unanswered.length === 0) {
    const loaded = useMessageStore.getState().byChannel[channelId] ?? [];
    patch(id, { after: newestMessageId(loaded) });
  } else if (!useOutboxStore.getState().serverDedupes) {
    const stored = await findStored(message, signal);
    if (stored) {
      useMessageStore.getState().addMessage(channelId, {
        ...stored,
        encryptedContent: plaintext,
        keyVersion: 0,
      });
      return;
    }
  }

  let encrypted: Awaited<ReturnType<typeof encryptMessage>>;
  try {
    if (!hasChannelKey(channelId)) await fetchAndCacheChannelKeys(channelId);
    encrypted = await encryptMessage(channelId, plaintext);
  } catch (err) {
    throw new SendError('This channel’s encryption key isn’t available.', {
      cause: err,
    });
  }
  if (over(id, signal)) return;

  const before = entry(id)?.unanswered ?? [];
  patch(id, { unanswered: [...before, encrypted.data] });
  try {
    const res = await postMessage(
      {
        channelId,
        encryptedContent: encrypted.data,
        keyVersion: encrypted.keyVersion,
        nonce: id,
        plaintext,
        replyToId: replyTo?.id,
        ...mentions,
      },
      signal,
    );
    if (res.idempotent && !useOutboxStore.getState().serverDedupes) {
      useOutboxStore.setState({ serverDedupes: true });
    }
  } catch (err) {
    if (err instanceof ConnectError && REFUSED.has(err.code)) {
      patch(id, { unanswered: before });
    }
    throw err;
  }
}

/**
 * Look on a server that doesn't deduplicate sends for an earlier attempt that
 * did get through. Someone who may not read the history can't look, so for
 * them there is none: they still get live messages, which would have cleared
 * a stored one.
 */
async function findStored(
  message: OutgoingMessage,
  signal: AbortSignal,
): Promise<Message | undefined> {
  let after = message.after;
  try {
    for (;;) {
      const res = await chatClient.getMessages(
        { channelId: message.channelId, after, limit: 100 },
        { signal },
      );
      const found = res.messages.find((m) => isAttemptOf(message, m));
      const last = res.messages[res.messages.length - 1];
      if (found || !after || !res.hasMore || !last) return found;
      after = last.id;
    }
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.PermissionDenied) {
      return undefined;
    }
    throw new SendError(
      'It may have been sent already, and checking didn’t work.',
      { cause: err },
    );
  }
}

function isAttemptOf(message: OutgoingMessage, stored: Message): boolean {
  const data = stored.encryptedContent;
  return message.unanswered.some(
    (sent) =>
      sent.length === data.length && sent.every((b, i) => b === data[i]),
  );
}

// An attempt that got through without its answer arriving shows up among the
// channel's messages like any other.
useMessageStore.subscribe((state, previous) => {
  for (const message of useOutboxStore.getState().messages) {
    if (message.unanswered.length === 0) continue;
    const id = message.channelId;
    const arrived = (['byChannel', 'pendingMessages'] as const).some(
      (list) =>
        state[list][id] !== previous[list][id] &&
        state[list][id]?.some((m) => isAttemptOf(message, m)),
    );
    if (arrived) useOutboxStore.getState().remove(message.id);
  }
});

// A reload or a closed tab would lose these for good, so the browser asks
// first. Electron has no such question: it would only refuse to quit.
globalThis.addEventListener?.('beforeunload', (e) => {
  if (!isElectron() && useOutboxStore.getState().messages.length > 0) {
    e.preventDefault();
  }
});

function describe(err: unknown): { error: string; canRetry: boolean } {
  const because = (error: string, canRetry = true) => ({ error, canRetry });
  if (err instanceof SendError) return because(err.message);
  if (!(err instanceof ConnectError)) {
    return because('Something went wrong.');
  }
  switch (err.code) {
    case Code.PermissionDenied:
      return because('You can’t send messages here right now.');
    case Code.NotFound:
      return because('This channel doesn’t exist anymore.');
    case Code.ResourceExhausted:
      return because('You’re sending too fast. Try again in a moment.');
    case Code.Unauthenticated:
      return because('Your session has expired. Log in again.');
    case Code.InvalidArgument:
      if (err.rawMessage.includes('too large'))
        return because('This message is too long.', false);
      if (err.rawMessage.includes('reply_to_id'))
        return because('The message you replied to is gone.', false);
      return because('The server didn’t accept this message.');
    case Code.Unavailable:
      return because('Couldn’t reach the server. Check your connection.');
    default:
      return because(
        err.cause instanceof TypeError
          ? 'Couldn’t reach the server. Check your connection.'
          : 'Something went wrong on the server.',
      );
  }
}
