import {
  getWebhookImageURL,
  type Webhook,
  type WebhookDelivery,
  WebhookDeliveryOutcome,
} from '@meza/core';
import {
  CameraIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeSlashIcon,
  GitBranchIcon,
  GitCommitIcon,
  GithubLogoIcon,
  GitPullRequestIcon,
  type Icon,
  LightningIcon,
  MinusCircleIcon,
  PaperPlaneTiltIcon,
  StarIcon,
  TagIcon,
  WarningCircleIcon,
  WebhooksLogoIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  type DeliveryView,
  describeDelivery,
  type IconKey,
  type Outcome,
  type Source,
  timeAgo,
  webhookHealth,
} from './describe.ts';

export const btnPrimary =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-accent px-3.5 py-2 text-sm font-medium text-black transition-colors hover:bg-accent-hover disabled:opacity-50';
export const btnQuiet =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-bg-tertiary px-3 py-1.5 text-sm text-text transition-colors hover:bg-bg-hover disabled:opacity-50';
export const btnGhost =
  'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text disabled:opacity-50';
export const btnDanger =
  'inline-flex w-fit items-center gap-1.5 rounded-md bg-error/12 px-3 py-1.5 text-sm font-medium text-error transition-colors hover:bg-error/20 disabled:opacity-50';
export const inputClass =
  'w-full rounded-md border border-border bg-bg-base px-3 py-2 text-sm text-text outline-none placeholder:text-text-subtle focus:border-accent/60 focus:ring-2 focus:ring-accent/15';

/* ───────── data ───────── */

const OUTCOMES: Record<number, Outcome> = {
  [WebhookDeliveryOutcome.POSTED]: 'posted',
  [WebhookDeliveryOutcome.IGNORED]: 'ignored',
  [WebhookDeliveryOutcome.FAILED]: 'failed',
  [WebhookDeliveryOutcome.TEST]: 'test',
};

export interface Delivery extends DeliveryView {
  id: string;
  at: number;
  latencyMs: number;
  sourceIp: string;
  messageId: string;
}

export function toDelivery(d: WebhookDelivery): Delivery {
  return {
    id: d.id,
    outcome:
      OUTCOMES[d.outcome] ??
      (!d.success ? 'failed' : d.messageId ? 'posted' : 'ignored'),
    code: d.errorCode,
    summary: d.requestBodyPreview,
    at: d.createdAt ? Number(d.createdAt.seconds) * 1000 : 0,
    latencyMs: d.latencyMs,
    sourceIp: d.sourceIp,
    messageId: d.messageId,
  };
}

export function sourceOf(w: Webhook): Source {
  return w.source === 'github' ? 'github' : 'generic';
}

/** A clock that ticks every 30s, for "4m ago". */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/* ───────── marks ───────── */

const ICONS: Record<IconKey, Icon> = {
  commit: GitCommitIcon,
  pullRequest: GitPullRequestIcon,
  issue: WarningCircleIcon,
  comment: ChatCircleIcon,
  tag: TagIcon,
  workflow: LightningIcon,
  branch: GitBranchIcon,
  star: StarIcon,
  connected: CheckCircleIcon,
  test: PaperPlaneTiltIcon,
  skipped: MinusCircleIcon,
  failed: XCircleIcon,
  message: ChatCircleIcon,
};

export function DeliveryIcon({ icon }: { icon: IconKey }) {
  const C = ICONS[icon];
  return <C size={16} weight="bold" aria-hidden="true" />;
}

const OUTCOME_TICK: Record<Outcome, string> = {
  posted: 'bg-success',
  ignored: 'bg-text-subtle',
  failed: 'bg-error',
  test: 'bg-info',
};

/** The last deliveries as ticks, oldest left, newest right. */
export function Pulse({
  deliveries,
  slots = 24,
  tall = false,
  now,
}: {
  deliveries: Delivery[];
  slots?: number;
  tall?: boolean;
  now: number;
}) {
  const ds = deliveries.slice(0, slots).reverse();
  return (
    <div
      className={`flex items-end gap-[3px] ${tall ? 'h-6' : 'h-4'}`}
      role="img"
      aria-label={`Last ${ds.length} deliveries`}
    >
      {Array.from({ length: slots - ds.length }, (_, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
          key={`e${i}`}
          className={`w-[3px] rounded-full bg-bg-hover ${tall ? 'h-2' : 'h-1.5'}`}
        />
      ))}
      {ds.map((x) => (
        <span
          key={x.id}
          title={`${describeDelivery(x).title} · ${timeAgo(x.at, now)}`}
          className={`w-[3px] rounded-full ${OUTCOME_TICK[x.outcome]} ${
            x.outcome === 'ignored' ? (tall ? 'h-3' : 'h-2') : 'h-full'
          }`}
        />
      ))}
    </div>
  );
}

/** The webhook's avatar, or its source's logo. */
export function SourceMark({
  source,
  avatarUrl,
  size = 40,
}: {
  source: Source;
  avatarUrl?: string;
  size?: number;
}) {
  const src = getWebhookImageURL(avatarUrl);
  const [failedSrc, setFailedSrc] = useState<string>();
  if (src && src !== failedSrc)
    return (
      <img
        src={src}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(src)}
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    );
  const Glyph = source === 'github' ? GithubLogoIcon : WebhooksLogoIcon;
  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full ${
        source === 'github'
          ? 'bg-bg-tertiary text-text ring-1 ring-inset ring-border-hover'
          : 'bg-accent-subtle text-accent'
      }`}
      style={{ width: size, height: size }}
    >
      <Glyph size={Math.round(size * 0.55)} weight="fill" aria-hidden="true" />
    </div>
  );
}

/** A SourceMark that changes the avatar when pressed. */
export function AvatarButton({
  source,
  avatarUrl,
  size,
  busy,
  progress,
  onClick,
}: {
  source: Source;
  avatarUrl?: string;
  size: number;
  busy?: boolean;
  progress?: number | null;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="group relative shrink-0 rounded-full disabled:opacity-60"
      aria-label="Change avatar"
      title="Change avatar"
      disabled={busy}
      onClick={onClick}
    >
      <SourceMark source={source} avatarUrl={avatarUrl} size={size} />
      {progress != null && (
        <span className="absolute inset-0 flex items-center justify-center rounded-full bg-bg-base/80 text-[11px] text-text-muted">
          {progress}%
        </span>
      )}
      <span
        className={`absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full bg-bg-elevated text-text-muted ring-2 ring-bg-elevated group-hover:text-text ${
          size > 44 ? 'h-6 w-6' : 'h-4.5 w-4.5'
        }`}
      >
        <CameraIcon
          size={size > 44 ? 13 : 11}
          weight="bold"
          aria-hidden="true"
        />
      </span>
    </button>
  );
}

export function SourceChip({ source }: { source: Source }) {
  return (
    <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted">
      {source === 'github' ? 'GitHub' : 'JSON'}
    </span>
  );
}

export function StatusText({
  deliveries,
  now,
}: {
  deliveries: Delivery[];
  now: number;
}) {
  const h = webhookHealth(deliveries);
  if (h === 'waiting')
    return (
      <span className="flex items-center gap-1.5 text-text-muted">
        <span className="relative flex h-2 w-2">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-text-muted/40" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-text-muted" />
        </span>
        Waiting for the first delivery
      </span>
    );
  if (h === 'failing') {
    const f = deliveries.find((x) => x.outcome === 'failed') as Delivery;
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-error">
        <span className="h-2 w-2 shrink-0 rounded-full bg-error" />
        <span className="truncate">
          {describeDelivery(f).title} · {timeAgo(f.at, now)}
        </span>
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-text-muted">
      <span className="h-2 w-2 shrink-0 rounded-full bg-success" />
      Last delivery {timeAgo(deliveries[0].at, now)}
    </span>
  );
}

/* ───────── copying ───────── */

/** A secret or URL to copy, with feedback that stays visible. */
export function Reveal({
  label,
  value,
  display,
  secret = false,
  hint,
}: {
  label: string;
  value: string;
  display?: ReactNode;
  secret?: boolean;
  hint?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [shown, setShown] = useState(!secret);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard refused (insecure origin); the value can still be selected.
      setShown(true);
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-text">{label}</span>
        {hint && (
          <span className="text-right text-[11px] text-text-subtle">
            {hint}
          </span>
        )}
      </div>
      <div
        className={`flex items-center gap-2 rounded-md border bg-bg-base py-1 pl-3 pr-1 transition-colors ${
          copied ? 'border-success/50' : 'border-border'
        }`}
      >
        <span
          className="min-w-0 flex-1 select-all truncate font-mono text-[12.5px] text-text"
          title={shown ? value : undefined}
        >
          {shown ? (display ?? value) : '•'.repeat(32)}
        </span>
        {secret && (
          <button
            type="button"
            onClick={() => setShown((s) => !s)}
            className="rounded p-1.5 text-text-muted hover:bg-bg-tertiary hover:text-text"
            aria-label={shown ? `Hide ${label}` : `Show ${label}`}
          >
            {shown ? (
              <EyeSlashIcon size={16} aria-hidden="true" />
            ) : (
              <EyeIcon size={16} aria-hidden="true" />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={copy}
          aria-label={`Copy ${label}`}
          className={`inline-flex shrink-0 items-center gap-1 rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
            copied
              ? 'bg-success/15 text-success'
              : 'bg-bg-tertiary text-text hover:bg-bg-hover'
          }`}
        >
          {copied ? (
            <CheckIcon size={14} weight="bold" aria-hidden="true" />
          ) : (
            <CopyIcon size={14} aria-hidden="true" />
          )}
          <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
    </div>
  );
}

/** A URL with the token part shortened, the way it's shown before copying. */
export function UrlDisplay({ url, github }: { url: string; github?: boolean }) {
  const m = url.match(/^(https?:\/\/)?(.*\/webhooks\/)([^/]+)\/([^/]+)$/);
  if (!m) return <>{url}</>;
  const short = (s: string) =>
    s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
  return (
    <>
      <span className="text-text-muted">{m[2]}</span>
      {short(m[3])}
      <span className="text-text-muted">/</span>
      {short(m[4])}
      {github && <span className="text-accent">/github</span>}
    </>
  );
}
