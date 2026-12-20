import { formatRelativeTime, getWebhookImageURL, toISO } from '@meza/core';
import { GithubLogoIcon, WebhooksLogoIcon } from '@phosphor-icons/react';
import * as Popover from '@radix-ui/react-popover';
import { memo, useState } from 'react';
import { Avatar } from '../shared/Avatar.tsx';
import { MarkdownRenderer } from '../shared/MarkdownRenderer.tsx';
import { WebhookEmbed } from './WebhookEmbed.tsx';
import {
  parseWebhookContent,
  type WebhookMessageContent,
  displayName as webhookDisplayName,
} from './webhookContent.ts';

interface WebhookMessageProps {
  encryptedContent: Uint8Array;
  createdAt?: { seconds: bigint };
  serverId: string | undefined;
  /** Continues the previous message's group: no avatar or name row. */
  grouped?: boolean;
}

export const WebhookMessage = memo(function WebhookMessage({
  encryptedContent,
  createdAt,
  serverId,
  grouped = false,
}: WebhookMessageProps) {
  const parsed = parseWebhookContent(encryptedContent);

  if (!parsed) {
    return (
      <div className="px-4 py-1 text-sm text-text-muted">
        Failed to parse webhook message
      </div>
    );
  }

  const displayName = webhookDisplayName(parsed);
  const avatarUrl = parsed.avatar_url || undefined;
  const time = createdAt ? new Date(Number(createdAt.seconds) * 1000) : null;

  return (
    <div
      className={`group relative flex gap-2 px-2 transition-colors hover:bg-bg-surface/50 ${
        grouped ? 'py-0.5' : 'mt-1 py-1'
      }`}
    >
      {/* Avatar column; in a group, the time on hover instead */}
      <div className="w-7 flex-shrink-0">
        {grouped ? (
          time && (
            <span
              className="block pt-3 text-right text-[10px] leading-none text-text-subtle opacity-0 group-hover:opacity-100"
              title={toISO(time)}
            >
              {time.toLocaleTimeString([], {
                hour: 'numeric',
                minute: '2-digit',
              })}
            </span>
          )
        ) : (
          <WebhookPopover
            parsed={parsed}
            avatarUrl={avatarUrl}
            displayName={displayName}
          >
            <button
              type="button"
              className="mt-0.5 cursor-pointer"
              aria-label={`${displayName} (webhook)`}
            >
              <WebhookAvatar
                parsed={parsed}
                avatarUrl={avatarUrl}
                displayName={displayName}
                size="md"
              />
            </button>
          </WebhookPopover>
        )}
      </div>

      {/* Content column */}
      <div className="min-w-0 flex-1 select-text">
        {!grouped && (
          <div className="flex items-baseline gap-2">
            <WebhookPopover
              parsed={parsed}
              avatarUrl={avatarUrl}
              displayName={displayName}
            >
              <button
                type="button"
                className="cursor-pointer text-sm font-medium text-text hover:underline"
              >
                {displayName}
              </button>
            </WebhookPopover>
            <BotBadge />
            {time && (
              <span className="text-xs text-text-subtle" title={toISO(time)}>
                {formatRelativeTime(time)}
              </span>
            )}
          </div>
        )}

        {/* Message text */}
        {parsed.content && (
          <div className="mt-0.5">
            <MarkdownRenderer content={parsed.content} serverId={serverId} />
          </div>
        )}

        {/* Embeds */}
        {parsed.embeds && parsed.embeds.length > 0 && (
          <div className="flex flex-col gap-1">
            {parsed.embeds.map((embed, i) => (
              <WebhookEmbed
                // biome-ignore lint/suspicious/noArrayIndexKey: embeds are static per message
                key={i}
                embed={embed}
                serverId={serverId}
                source={parsed.source}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

function BotBadge() {
  return (
    <span className="inline-block translate-y-[-1px] rounded bg-bg-tertiary px-1 py-px text-[10px] font-semibold uppercase leading-none text-text-muted">
      Bot
    </span>
  );
}

/**
 * The sender's avatar, the webhook's uploaded one, or the mark of where its
 * messages come from: GitHub's for GitHub events, a webhook glyph otherwise.
 * An avatar that can't be loaded, or only from its own host, shows as an
 * initial.
 */
function WebhookAvatar({
  parsed,
  avatarUrl,
  displayName,
  size,
}: {
  parsed: WebhookMessageContent;
  avatarUrl: string | undefined;
  displayName: string;
  size: 'md' | 'lg';
}) {
  const [failed, setFailed] = useState(false);
  const src = failed ? undefined : getWebhookImageURL(avatarUrl);
  const box = size === 'md' ? 'h-7 w-7' : 'h-8 w-8';
  if (src)
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        className={`${box} flex-shrink-0 rounded-full bg-bg-tertiary object-cover`}
        onError={() => setFailed(true)}
      />
    );
  if (avatarUrl) return <Avatar displayName={displayName} size={size} />;
  const github = parsed.source === 'github';
  const Mark = github ? GithubLogoIcon : WebhooksLogoIcon;
  return (
    <span
      className={`flex ${box} items-center justify-center rounded-full ${
        github
          ? 'bg-bg-tertiary text-text ring-1 ring-border-hover ring-inset'
          : 'bg-accent-subtle text-accent'
      }`}
    >
      <Mark size={size === 'md' ? 16 : 18} weight="fill" aria-hidden="true" />
    </span>
  );
}

function WebhookPopover({
  parsed,
  avatarUrl,
  displayName,
  children,
}: {
  parsed: WebhookMessageContent;
  avatarUrl: string | undefined;
  displayName: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const hasOverride =
    parsed.username && parsed.username !== parsed.webhook_name;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild onContextMenu={() => setOpen(false)}>
        {children}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="z-50 w-64 rounded-lg border border-border bg-bg-overlay shadow-lg data-[state=open]:animate-scale-in data-[state=closed]:animate-scale-out"
          side="top"
          align="center"
          sideOffset={8}
          collisionPadding={16}
        >
          <div className="flex flex-col">
            <div className="h-10 w-full rounded-t-lg bg-bg-surface" />
            <div className="px-3 -mt-4">
              <span className="inline-flex rounded-full ring-3 ring-bg-overlay">
                <WebhookAvatar
                  parsed={parsed}
                  avatarUrl={avatarUrl}
                  displayName={displayName}
                  size="lg"
                />
              </span>
            </div>
            <div className="px-3 pt-2 pb-3">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-base font-semibold text-text truncate">
                  {displayName}
                </span>
                <BotBadge />
              </div>

              <div className="space-y-1 text-sm text-text-muted">
                {hasOverride && (
                  <div>
                    <span className="text-text-subtle">Webhook: </span>
                    {parsed.webhook_name}
                  </div>
                )}
                <div>
                  <span className="text-text-subtle">ID: </span>
                  <span className="font-mono text-xs">{parsed.webhook_id}</span>
                </div>
              </div>
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
