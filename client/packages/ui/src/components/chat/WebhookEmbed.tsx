import { getGitHubAvatarURL, getWebhookImageURL } from '@meza/core';
import {
  ChatCenteredTextIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  GitBranchIcon,
  GitCommitIcon,
  GithubLogoIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  type Icon,
  InfoIcon,
  ProhibitIcon,
  RecordIcon,
  RocketLaunchIcon,
  StarIcon,
  TagIcon,
  TrashIcon,
  WarningIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import { memo, useState } from 'react';
import { MarkdownRenderer } from '../shared/MarkdownRenderer.tsx';
import { TokenText } from '../shared/TokenText.tsx';

interface WebhookEmbedAuthorData {
  name: string;
  /** A signed path on Meza's media service, never the image's own URL. */
  icon_url?: string;
  url?: string;
  /** GitHub user ID; the avatar is served by Meza's media service. */
  github_user_id?: number;
}

export interface WebhookEmbedFieldData {
  name: string;
  value: string;
  inline?: boolean;
}

export interface WebhookEmbedData {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  author?: WebhookEmbedAuthorData;
  fields?: WebhookEmbedFieldData[];
  /** A name from the server's fixed icon vocabulary. */
  icon?: string;
  /** Plain text, shown small under the embed. */
  footer?: string;
}

interface WebhookEmbedProps {
  embed: WebhookEmbedData;
  serverId: string | undefined;
  /** "github" shows GitHub's mark in the footer. */
  source?: string;
}

/** The server's icon vocabulary (webhookEmbedIcons in webhook_execute.go). */
const ICONS: Record<string, Icon> = {
  commit: GitCommitIcon,
  branch: GitBranchIcon,
  tag: TagIcon,
  deleted: TrashIcon,
  pull_request: GitPullRequestIcon,
  pull_request_draft: GitPullRequestIcon,
  pull_request_closed: GitPullRequestIcon,
  merged: GitMergeIcon,
  issue: RecordIcon,
  issue_closed: CheckCircleIcon,
  issue_not_planned: ProhibitIcon,
  comment: ChatCircleIcon,
  approved: CheckCircleIcon,
  changes_requested: XCircleIcon,
  review: ChatCenteredTextIcon,
  release: RocketLaunchIcon,
  star: StarIcon,
  success: CheckCircleIcon,
  failure: XCircleIcon,
  warning: WarningIcon,
  info: InfoIcon,
};

function colorToHex(color: number): string {
  return `#${color.toString(16).padStart(6, '0')}`;
}

function safeLink(url: string | undefined): string | undefined {
  return url?.startsWith('https://') ? url : undefined;
}

const MAX_VISIBLE_FIELDS = 6;

export const WebhookEmbed = memo(function WebhookEmbed({
  embed,
  serverId,
  source,
}: WebhookEmbedProps) {
  const [fieldsExpanded, setFieldsExpanded] = useState(false);

  const { author, description, footer } = embed;
  const fields = embed.fields ?? [];
  const hasTitle = !!embed.title;
  const hasFields = fields.length > 0;

  if (!hasTitle && !description && !hasFields && !author) return null;

  const accent =
    embed.color !== undefined ? colorToHex(embed.color) : undefined;
  const Glyph = embed.icon ? ICONS[embed.icon] : undefined;
  const link = safeLink(embed.url);

  const visibleFields =
    hasFields && !fieldsExpanded ? fields.slice(0, MAX_VISIBLE_FIELDS) : fields;
  const hiddenCount = fields.length - MAX_VISIBLE_FIELDS;

  return (
    <div className="relative mt-1 max-w-xl overflow-hidden rounded-md border border-border bg-bg-surface">
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 w-1 bg-border-hover"
        style={accent ? { background: accent } : undefined}
      />
      <div className="flex flex-col gap-1.5 py-3 pr-3.5 pl-4">
        {author && <EmbedAuthor author={author} />}

        {hasTitle && (
          <div className="flex items-start gap-1.5">
            {Glyph && (
              <Glyph
                size={16}
                weight="bold"
                className={`mt-[3px] shrink-0 ${accent ? '' : 'text-text-muted'}`}
                style={accent ? { color: accent } : undefined}
                aria-hidden="true"
              />
            )}
            {link ? (
              <a
                href={link}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 break-words text-sm font-semibold text-accent hover:underline"
              >
                <TokenText text={embed.title ?? ''} serverId={serverId} />
              </a>
            ) : (
              <span className="min-w-0 break-words text-sm font-semibold text-text">
                <TokenText text={embed.title ?? ''} serverId={serverId} />
              </span>
            )}
          </div>
        )}

        {description && (
          <div className="min-w-0 [&_.markdown-body]:text-sm">
            <MarkdownRenderer
              content={description}
              serverId={serverId}
              variant="embed"
            />
          </div>
        )}

        {/* Fields (plain text for performance) */}
        {hasFields && (
          <div className="flex flex-wrap gap-x-5 gap-y-1.5 pt-0.5">
            {visibleFields.map((field, i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: embed fields are static
                key={i}
                className={field.inline ? 'min-w-0' : 'min-w-0 basis-full'}
              >
                <div className="text-xs font-semibold text-text-muted">
                  <TokenText text={field.name} serverId={serverId} />
                </div>
                <div className="break-words text-sm text-text">
                  <TokenText text={field.value} serverId={serverId} />
                </div>
              </div>
            ))}
          </div>
        )}
        {hiddenCount > 0 && !fieldsExpanded && (
          <button
            type="button"
            onClick={() => setFieldsExpanded(true)}
            className="text-left text-xs text-accent hover:underline"
          >
            Show {hiddenCount} more field{hiddenCount !== 1 ? 's' : ''}
          </button>
        )}

        {footer && (
          <div className="flex min-w-0 items-center gap-1.5 pt-0.5 text-[11px] text-text-subtle">
            {source === 'github' && (
              <GithubLogoIcon
                size={12}
                weight="fill"
                className="shrink-0"
                aria-hidden="true"
              />
            )}
            <span className="truncate">
              <TokenText text={footer} serverId={serverId} />
            </span>
          </div>
        )}
      </div>
    </div>
  );
});

/** Small round avatar and bold name, above the title. */
function EmbedAuthor({ author }: { author: WebhookEmbedAuthorData }) {
  const [failed, setFailed] = useState(false);
  const avatar = failed
    ? undefined
    : (getGitHubAvatarURL(author.github_user_id) ??
      getWebhookImageURL(author.icon_url));
  const link = safeLink(author.url);
  const name = (
    <span className="truncate text-[13px] font-semibold text-text">
      {author.name}
    </span>
  );
  return (
    <div className="flex min-w-0 items-center gap-2">
      {avatar ? (
        <img
          src={avatar}
          alt=""
          className="h-5 w-5 shrink-0 rounded-full bg-bg-tertiary object-cover"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      ) : (
        <span
          aria-hidden="true"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-bg-tertiary text-[10px] font-medium text-text-muted"
        >
          {author.name.charAt(0).toUpperCase()}
        </span>
      )}
      {link ? (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className="min-w-0 hover:underline"
        >
          {name}
        </a>
      ) : (
        name
      )}
    </div>
  );
}
