import {
  createWebhook,
  getApiOrigin,
  listWebhookDeliveries,
  type Webhook,
} from '@meza/core';
import {
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  KeyIcon,
  PaperPlaneTiltIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import { type ReactNode, useEffect, useState } from 'react';
import {
  btnGhost,
  btnPrimary,
  btnQuiet,
  inputClass,
  Reveal,
  SourceMark,
  toDelivery,
  UrlDisplay,
} from './atoms.tsx';
import {
  type Described,
  describeDelivery,
  pingSource,
  readWebhookResponse,
  type Source,
  type TestResult,
  webhookUrls,
} from './describe.ts';
import { AvatarPicker, useWebhookAvatar } from './useWebhookAvatar.tsx';

type Created = Awaited<ReturnType<typeof createWebhook>>;

export function CreateWebhookDialog({
  open,
  initialSource,
  channelId,
  channelName,
  onCreated,
  onClose,
}: {
  open: boolean;
  initialSource: Source;
  channelId: string;
  channelName: string;
  onCreated: (w: Webhook) => void;
  onClose: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 z-50 max-h-[92dvh] overflow-y-auto rounded-t-xl border border-border bg-bg-elevated p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-lg sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-full sm:max-w-xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-6"
          data-testid="webhook-create-dialog"
        >
          {open && (
            <CreateFlow
              initialSource={initialSource}
              channelId={channelId}
              channelName={channelName}
              onCreated={onCreated}
              onClose={onClose}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function CreateFlow({
  initialSource,
  channelId,
  channelName,
  onCreated,
  onClose,
}: {
  initialSource: Source;
  channelId: string;
  channelName: string;
  onCreated: (w: Webhook) => void;
  onClose: () => void;
}) {
  const [source, setSource] = useState<Source>(initialSource);
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [avatarUrl, setAvatarUrl] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Created | null>(null);
  const [verified, setVerified] = useState<string | null>(null);
  const avatar = useWebhookAvatar(setAvatarUrl);

  const shownName = nameTouched ? name : source === 'github' ? 'GitHub' : name;

  const create = async () => {
    setCreating(true);
    setError('');
    try {
      const res = await createWebhook(
        channelId,
        shownName.trim(),
        avatarUrl || undefined,
        source,
      );
      setCreated(res);
      onCreated(res.webhook);
    } catch (e) {
      setError(
        e instanceof Error && /limit|maximum/i.test(e.message)
          ? 'This channel has as many webhooks as it can have.'
          : 'Couldn’t create the webhook. Try again.',
      );
    } finally {
      setCreating(false);
    }
  };

  if (!created) {
    return (
      <Shell
        step={1}
        title="New webhook"
        footer={
          <>
            <Dialog.Close className={btnGhost}>Cancel</Dialog.Close>
            <button
              type="button"
              className={btnPrimary}
              disabled={!shownName.trim() || creating || avatar.busy}
              onClick={create}
            >
              {creating ? 'Creating…' : 'Create webhook'}
            </button>
          </>
        }
      >
        <div className="space-y-5">
          <fieldset className="grid gap-3 sm:grid-cols-2">
            <legend className="sr-only">Source</legend>
            <SourceTile
              source="github"
              selected={source === 'github'}
              onSelect={() => setSource('github')}
            />
            <SourceTile
              source="generic"
              selected={source === 'generic'}
              onSelect={() => setSource('generic')}
            />
          </fieldset>
          <div className="space-y-1.5">
            <label
              htmlFor="webhook-name"
              className="text-xs font-medium text-text"
            >
              Name{' '}
              <span className="font-normal text-text-subtle">
                · shown on its messages
              </span>
            </label>
            <div className="flex items-center gap-3">
              <AvatarPicker
                avatar={avatar}
                source={source}
                avatarUrl={avatarUrl}
                size={40}
              />
              <input
                id="webhook-name"
                value={shownName}
                onChange={(e) => {
                  setNameTouched(true);
                  setName(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && shownName.trim()) create();
                }}
                maxLength={80}
                placeholder={source === 'github' ? 'GitHub' : 'e.g. Deploys'}
                className={inputClass}
              />
            </div>
            {avatar.error && (
              <p className="text-xs text-error">{avatar.error}</p>
            )}
          </div>
          {error && <p className="text-sm text-error">{error}</p>}
        </div>
      </Shell>
    );
  }

  const urls = webhookUrls(getApiOrigin(), created.url);

  if (source === 'generic') {
    return (
      <Shell
        step={verified !== null ? 3 : 2}
        title="Connect your service"
        footer={
          <button type="button" className={btnPrimary} onClick={onClose}>
            Done
          </button>
        }
      >
        <GenericConnect
          url={urls.generic}
          channelName={channelName}
          onVerified={() => setVerified('')}
        />
      </Shell>
    );
  }

  return (
    <Shell
      step={verified !== null ? 3 : 2}
      title="Connect GitHub"
      footer={
        verified !== null ? (
          <button type="button" className={btnPrimary} onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button type="button" className={btnGhost} onClick={onClose}>
              I’ll finish later
            </button>
            <button type="button" className={btnPrimary} disabled>
              Waiting for ping…
            </button>
          </>
        )
      }
    >
      <div className="space-y-5">
        <ol className="space-y-4">
          <StepRow
            n={1}
            title="In GitHub, open Settings → Webhooks → Add webhook"
            detail="On the repository, or the organization for every repo in it."
          />
          <StepRow n={2} title="Paste the payload URL and secret">
            <div className="mt-2.5 space-y-3">
              <Reveal
                label="Payload URL"
                value={urls.github}
                display={<UrlDisplay url={urls.generic} github />}
              />
              {created.secret && (
                <Reveal
                  label="Secret"
                  value={created.secret}
                  secret
                  hint="GitHub signs every delivery with it"
                />
              )}
            </div>
          </StepRow>
          <StepRow
            n={3}
            title="Set Content type to application/json and add the webhook"
            detail="“Send me everything” is fine: Meza skips events it doesn’t post, and GitHub still sees a success."
          />
        </ol>
        <PingListener
          webhookId={created.webhook.id}
          verified={verified}
          onVerified={setVerified}
        />
        <p className="flex items-center gap-1.5 text-xs text-warning">
          <KeyIcon size={14} className="shrink-0" aria-hidden="true" />
          The URL and secret are only shown now. You can generate new ones
          later.
        </p>
      </div>
    </Shell>
  );
}

function Shell({
  step,
  title,
  children,
  footer,
}: {
  step: 1 | 2 | 3;
  title: string;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-4">
        <Dialog.Title className="text-base font-semibold text-text-primary">
          {title}
        </Dialog.Title>
        <div className="flex items-center gap-3">
          <Steps step={step} />
          <Dialog.Close
            className="-mr-1.5 rounded p-1.5 text-text-muted hover:bg-bg-tertiary hover:text-text"
            aria-label="Close"
          >
            <XIcon size={16} aria-hidden="true" />
          </Dialog.Close>
        </div>
      </div>
      <div className="mt-5">{children}</div>
      <div className="mt-6 flex items-center justify-end gap-2">{footer}</div>
    </>
  );
}

function Steps({ step }: { step: 1 | 2 | 3 }) {
  const labels = ['Source', 'Connect', 'Verify'];
  return (
    <ol className="flex items-center gap-2 text-xs" aria-label="Progress">
      {labels.map((l, i) => {
        const n = i + 1;
        const done = n < step;
        const cur = n === step;
        return (
          <li
            key={l}
            className="flex items-center gap-2"
            aria-current={cur ? 'step' : undefined}
          >
            <span
              className={`flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold ${
                done
                  ? 'bg-accent text-black'
                  : cur
                    ? 'bg-text text-bg-base'
                    : 'bg-bg-tertiary text-text-subtle'
              }`}
            >
              {done ? (
                <CheckIcon size={11} weight="bold" aria-hidden="true" />
              ) : (
                n
              )}
            </span>
            <span
              className={
                cur
                  ? 'font-medium text-text'
                  : 'hidden text-text-muted sm:inline'
              }
            >
              {l}
            </span>
            {n < 3 && <span className="h-px w-3 bg-border sm:w-6" />}
          </li>
        );
      })}
    </ol>
  );
}

function SourceTile({
  source,
  selected,
  onSelect,
}: {
  source: Source;
  selected: boolean;
  onSelect: () => void;
}) {
  const gh = source === 'github';
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={`flex flex-1 flex-col items-start gap-2.5 rounded-lg border p-4 text-left transition-colors ${
        selected
          ? 'border-accent/60 bg-accent/[0.06]'
          : 'border-border hover:border-border-hover hover:bg-bg-surface'
      }`}
    >
      <div className="flex w-full items-center justify-between">
        <SourceMark source={source} size={32} />
        <span
          className={`flex h-4 w-4 items-center justify-center rounded-full border ${
            selected
              ? 'border-accent bg-accent text-black'
              : 'border-border-hover'
          }`}
        >
          {selected && <CheckIcon size={10} weight="bold" aria-hidden="true" />}
        </span>
      </div>
      <div>
        <div className="text-sm font-medium text-text">
          {gh ? 'GitHub' : 'Generic JSON'}
        </div>
        <div className="mt-0.5 text-xs leading-relaxed text-text-muted">
          {gh
            ? 'Pull requests, pushes, issues, releases and failed CI from a repo or org.'
            : 'Anything that can POST JSON: CI, monitoring, cron jobs, scripts.'}
        </div>
      </div>
    </button>
  );
}

function StepRow({
  n,
  title,
  detail,
  children,
}: {
  n: number;
  title: string;
  detail?: string;
  children?: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-bg-tertiary text-[11px] font-semibold text-text-muted">
        {n}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-sm text-text">{title}</div>
        {detail && (
          <div className="mt-0.5 text-xs text-text-muted">{detail}</div>
        )}
        {children}
      </div>
    </li>
  );
}

const PING_POLL_MS = 2500;

/**
 * Watches the delivery log for GitHub's ping, which it sends the moment the
 * webhook is added. A failure that arrives first is shown instead.
 */
function PingListener({
  webhookId,
  verified,
  onVerified,
}: {
  webhookId: string;
  verified: string | null;
  onVerified: (from: string) => void;
}) {
  const [failure, setFailure] = useState<Described | null>(null);

  useEffect(() => {
    if (verified !== null) return;
    let stopped = false;
    const poll = async () => {
      try {
        const ds = (await listWebhookDeliveries(webhookId, 5)).map(toDelivery);
        if (stopped) return;
        const ping = ds.find(
          (d) => d.outcome === 'test' && d.summary.startsWith('ping · '),
        );
        if (ping) {
          onVerified(pingSource(ping.summary) ?? '');
          return;
        }
        const failed = ds.find((d) => d.outcome === 'failed');
        setFailure(failed ? describeDelivery(failed) : null);
      } catch {
        // Try again on the next tick.
      }
    };
    poll();
    const t = setInterval(poll, PING_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [webhookId, verified, onVerified]);

  if (verified !== null)
    return (
      <div
        className="flex items-center gap-3 rounded-lg bg-success/10 px-4 py-3"
        aria-live="polite"
      >
        <CheckCircleIcon
          size={22}
          weight="fill"
          className="shrink-0 text-success"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-text">
            GitHub is connected
          </div>
          <div className="text-xs text-text-muted">
            Ping received{verified ? ` from ${verified}` : ''} and its signature
            verified.
          </div>
        </div>
      </div>
    );

  if (failure)
    return (
      <div
        className="flex items-start gap-3 rounded-lg border border-error/30 bg-error/[0.07] px-4 py-3"
        aria-live="polite"
      >
        <WarningCircleIcon
          size={20}
          weight="fill"
          className="mt-px shrink-0 text-error"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-text">
            GitHub reached Meza, but: {failure.title.toLowerCase()}
          </div>
          <div className="text-xs text-text-muted">
            {failure.hint ?? failure.detail} Still listening…
          </div>
        </div>
      </div>
    );

  return (
    <div
      className="flex items-center gap-3 rounded-lg bg-bg-base px-4 py-3"
      aria-live="polite"
    >
      <span className="relative flex h-5 w-5 shrink-0 items-center justify-center">
        <span className="absolute h-5 w-5 animate-ping rounded-full bg-accent/25" />
        <span className="relative h-2.5 w-2.5 rounded-full bg-accent" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-sm text-text">Listening for GitHub’s ping…</div>
        <div className="text-xs text-text-muted">
          GitHub sends one as soon as you add the webhook. If it says the
          delivery failed and nothing shows here, the request never reached
          Meza.
        </div>
      </div>
    </div>
  );
}

const FIELDS: [string, string][] = [
  ['content', 'Message text, in Markdown. Needed when there are no embeds.'],
  ['username', 'Overrides the name for this message.'],
  ['avatar_url', 'Overrides the avatar for this message (HTTPS).'],
  ['embeds', 'Up to 10 rich embeds: title, description, url, color, fields.'],
];

function GenericConnect({
  url,
  channelName,
  onVerified,
}: {
  url: string;
  channelName: string;
  onVerified: () => void;
}) {
  const [tab, setTab] = useState<'curl' | 'fields'>('curl');
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const curl = `curl -X POST '${url}' \\\n  -H "Content-Type: application/json" \\\n  -d '{"content": "Deploy finished ✅"}'`;

  const copyCurl = async () => {
    try {
      await navigator.clipboard.writeText(curl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Nothing to do: the snippet stays selectable.
    }
  };

  // Posts through the public URL, the way a real sender would, so it proves
  // the URL is reachable from here and not only that the webhook can post.
  const sendTest = async () => {
    setSending(true);
    setResult(null);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Test from Meza ✅' }),
      });
      const r = readWebhookResponse(res.status, await res.text());
      setResult(r);
      if (r.ok) onVerified();
    } catch {
      setResult({
        ok: false,
        error:
          'The request didn’t reach Meza. Something between this browser and the server blocked it: a proxy, firewall or extension.',
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-5">
      <Reveal
        label="Webhook URL"
        value={url}
        display={<UrlDisplay url={url} />}
      />
      <div className="overflow-hidden rounded-lg border border-border">
        <div
          className="flex items-center gap-1 border-b border-border bg-bg-base px-2 py-1.5 text-xs"
          role="tablist"
        >
          {(['curl', 'fields'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={`rounded px-2 py-1 ${
                tab === t
                  ? 'bg-bg-tertiary font-medium text-text'
                  : 'text-text-muted hover:text-text'
              }`}
            >
              {t === 'curl' ? 'curl' : 'Fields'}
            </button>
          ))}
          {tab === 'curl' && (
            <button
              type="button"
              onClick={copyCurl}
              className={`ml-auto inline-flex items-center gap-1 rounded px-2 py-1 ${
                copied ? 'text-success' : 'text-text-muted hover:text-text'
              }`}
              aria-label="Copy curl command"
            >
              {copied ? (
                <CheckIcon size={14} weight="bold" aria-hidden="true" />
              ) : (
                <CopyIcon size={14} aria-hidden="true" />
              )}
              {copied && 'Copied'}
            </button>
          )}
        </div>
        {tab === 'curl' ? (
          <pre className="overflow-x-auto bg-bg-base px-4 py-3 font-mono text-[12px] leading-relaxed text-text-muted">
            <span className="text-text">curl</span> -X POST{' '}
            <span className="text-accent">$WEBHOOK_URL</span> \{'\n'}
            {'  '}-H{' '}
            <span className="text-info">"Content-Type: application/json"</span>{' '}
            \{'\n'}
            {'  '}-d{' '}
            <span className="text-info">{`'{"content": "Deploy finished ✅"}'`}</span>
          </pre>
        ) : (
          <dl className="space-y-2 bg-bg-base px-4 py-3 text-xs">
            {FIELDS.map(([k, v]) => (
              <div key={k} className="flex gap-3">
                <dt className="w-20 shrink-0 font-mono text-text">{k}</dt>
                <dd className="text-text-muted">{v}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      <div className="space-y-2 rounded-lg bg-bg-base px-4 py-3">
        <div className="flex items-center gap-3">
          <PaperPlaneTiltIcon
            size={20}
            className="shrink-0 text-accent"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <div className="text-sm text-text">Send a test message</div>
            <div className="text-xs text-text-muted">
              Posts “Test from Meza” to #{channelName} through the public URL,
              the way a real sender would.
            </div>
          </div>
          <button
            type="button"
            className={btnQuiet}
            onClick={sendTest}
            disabled={sending}
          >
            {sending ? 'Sending…' : 'Send test'}
          </button>
        </div>
        {result && (
          <p
            aria-live="polite"
            className={`flex items-start gap-1.5 text-xs ${result.ok ? 'text-success' : 'text-error'}`}
          >
            {result.ok ? (
              <CheckCircleIcon
                size={14}
                weight="fill"
                className="mt-px shrink-0"
                aria-hidden="true"
              />
            ) : (
              <WarningCircleIcon
                size={14}
                weight="fill"
                className="mt-px shrink-0"
                aria-hidden="true"
              />
            )}
            {result.ok
              ? `Posted to #${channelName}. The URL works from here.`
              : result.error}
          </p>
        )}
      </div>
      <p className="flex items-center gap-1.5 text-xs text-warning">
        <KeyIcon size={14} className="shrink-0" aria-hidden="true" />
        The URL is only shown now. You can generate a new one later.
      </p>
    </div>
  );
}
