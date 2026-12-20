import {
  type OutgoingMessage,
  retryText,
  useOutboxStore,
  useToastStore,
} from '@meza/core';
import { SpinnerGapIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { useMemo } from 'react';
import { useDisplayName } from '../../hooks/useDisplayName.ts';
import { copyText } from '../../utils/clipboard.ts';
import { MarkdownRenderer } from '../shared/MarkdownRenderer.tsx';

const ACTION =
  'rounded px-2 py-1 text-xs font-medium hover:bg-bg-surface max-md:min-h-10 max-md:px-3';

/**
 * The channel's messages that weren't sent, above the composer: there they
 * show wherever the list is scrolled, and without a composer too (a missing
 * key). Also one that is still sending after a few seconds.
 */
export function UnsentMessages({
  channelId,
  serverId,
}: {
  channelId: string;
  serverId?: string;
}) {
  const outbox = useOutboxStore((s) => s.messages);
  const unsent = useMemo(
    () => outbox.filter((m) => m.channelId === channelId && m.visible),
    [outbox, channelId],
  );
  if (unsent.length === 0) return null;
  return (
    <ul
      aria-label="Messages not sent"
      className="max-h-[35vh] flex-shrink-0 divide-y divide-border overflow-y-auto border-t border-border"
    >
      {unsent.map((m) => (
        <UnsentMessage key={m.id} message={m} serverId={serverId} />
      ))}
    </ul>
  );
}

function UnsentMessage({
  message,
  serverId,
}: {
  message: OutgoingMessage;
  serverId?: string;
}) {
  const { id, text, replyTo, status, error, canRetry } = message;
  const replyName = useDisplayName(replyTo?.authorId ?? '', serverId);
  const failed = status === 'failed';

  async function copy() {
    const copied = await copyText(text);
    useToastStore
      .getState()
      .addToast(
        copied ? 'Message copied.' : 'Couldn’t copy the message.',
        copied ? 'info' : 'error',
      );
  }

  return (
    <li className="px-4 py-2 max-md:px-3" data-testid="unsent-message">
      {replyTo && (
        <p className="truncate text-xs text-text-muted">
          Replying to {replyName}
        </p>
      )}
      <div
        className={`text-sm select-text break-words ${failed ? '' : 'opacity-60'}`}
      >
        <MarkdownRenderer content={text} serverId={serverId} />
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2">
        {failed ? (
          <>
            <p
              role="alert"
              className="flex min-w-0 items-center gap-1.5 text-xs text-error"
            >
              <WarningCircleIcon
                size={14}
                className="flex-shrink-0"
                aria-hidden="true"
              />
              Not sent. {error}
            </p>
            <div className="-mx-2 flex max-md:-mx-3">
              {canRetry && (
                <button
                  type="button"
                  className={`${ACTION} text-accent`}
                  onClick={() => void retryText(id)}
                >
                  Retry
                </button>
              )}
              <button
                type="button"
                className={`${ACTION} text-text-muted hover:text-text`}
                onClick={() => void copy()}
              >
                Copy text
              </button>
              <button
                type="button"
                className={`${ACTION} text-text-muted hover:text-error`}
                onClick={() => useOutboxStore.getState().remove(id)}
              >
                Discard
              </button>
            </div>
          </>
        ) : (
          <output className="flex items-center gap-1.5 text-xs text-text-muted">
            <SpinnerGapIcon
              size={14}
              className="animate-spin"
              aria-hidden="true"
            />
            Sending…
          </output>
        )}
      </div>
    </li>
  );
}
