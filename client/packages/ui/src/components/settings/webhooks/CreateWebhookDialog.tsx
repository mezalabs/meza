import { createWebhook, getApiOrigin, type Webhook } from '@meza/core';
import {
  ArrowLeftIcon,
  CheckIcon,
  CopyIcon,
  XIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import { type ReactNode, useState } from 'react';
import {
  btnPrimary,
  btnQuiet,
  inputClass,
  Reveal,
  SourceMark,
  UrlDisplay,
} from './atoms.tsx';
import {
  readWebhookResponse,
  type Source,
  type TestResult,
  webhookUrls,
} from './describe.ts';

type Created = Awaited<ReturnType<typeof createWebhook>>;

export function CreateWebhookDialog({
  open,
  channelId,
  channelName,
  onCreated,
  onClose,
}: {
  open: boolean;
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
          className="fixed inset-x-0 bottom-0 z-50 max-h-[92dvh] overflow-y-auto rounded-t-xl border border-border bg-bg-elevated p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-lg sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-full sm:max-w-md sm:has-[[data-wide]]:max-w-xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-6"
          data-testid="webhook-create-dialog"
        >
          {open && (
            <CreateFlow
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
  channelId,
  channelName,
  onCreated,
  onClose,
}: {
  channelId: string;
  channelName: string;
  onCreated: (w: Webhook) => void;
  onClose: () => void;
}) {
  const [source, setSource] = useState<Source | null>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Created | null>(null);

  const create = async (src: Source, webhookName: string) => {
    if (creating || !webhookName.trim()) return;
    setCreating(true);
    setError('');
    try {
      const res = await createWebhook(
        channelId,
        webhookName.trim(),
        undefined,
        src,
      );
      setSource(src);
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

  if (created) {
    const urls = webhookUrls(getApiOrigin(), created.url);
    return source === 'github' ? (
      <GitHubConnect
        url={urls.github}
        displayUrl={urls.generic}
        onClose={onClose}
      />
    ) : (
      <Shell
        title="New JSON webhook"
        footer={
          <button type="button" className={btnPrimary} onClick={onClose}>
            Done
          </button>
        }
      >
        <GenericConnect url={urls.generic} channelName={channelName} />
      </Shell>
    );
  }

  if (source === 'generic')
    return (
      <Shell
        title="New JSON webhook"
        onBack={() => {
          setSource(null);
          setName('');
          setError('');
        }}
        footer={
          <button
            type="button"
            className={btnPrimary}
            disabled={!name.trim() || creating}
            onClick={() => create('generic', name)}
          >
            {creating ? 'Creating…' : 'Continue'}
          </button>
        }
      >
        <div className="space-y-1.5">
          <label
            htmlFor="webhook-name"
            className="text-xs font-medium text-text"
          >
            Name
          </label>
          <input
            id="webhook-name"
            // biome-ignore lint/a11y/noAutofocus: the dialog's only field
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') create('generic', name);
            }}
            maxLength={80}
            placeholder="e.g. Deploys"
            className={inputClass}
          />
          {error && <p className="text-sm text-error">{error}</p>}
        </div>
      </Shell>
    );

  return (
    <Shell title="New webhook">
      <div className="grid gap-2.5 sm:grid-cols-2">
        <SourceCard
          source="github"
          label="GitHub"
          hint="Repo or org"
          disabled={creating}
          // Named after its repository or organization by its first delivery.
          onPick={() => create('github', GITHUB_DEFAULT_NAME)}
        />
        <SourceCard
          source="generic"
          label="Generic JSON"
          hint="Any JSON sender"
          disabled={creating}
          onPick={() => setSource('generic')}
        />
      </div>
      {error && <p className="mt-3 text-sm text-error">{error}</p>}
    </Shell>
  );
}

/** Matches githubDefaultWebhookName on the server, which renames from it. */
const GITHUB_DEFAULT_NAME = 'GitHub';

function Shell({
  title,
  children,
  footer,
  onBack,
  step,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onBack?: () => void;
  step?: 1 | 2;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-1.5">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="-ml-1.5 rounded p-1.5 text-text-muted hover:bg-bg-tertiary hover:text-text"
              aria-label="Back"
            >
              <ArrowLeftIcon size={16} aria-hidden="true" />
            </button>
          )}
          <Dialog.Title className="truncate text-base font-semibold text-text-primary">
            {title}
          </Dialog.Title>
        </div>
        <div className="flex items-center gap-3">
          {step && <Steps step={step} />}
          <Dialog.Close
            className="-mr-1.5 rounded p-1.5 text-text-muted hover:bg-bg-tertiary hover:text-text"
            aria-label="Close"
          >
            <XIcon size={16} aria-hidden="true" />
          </Dialog.Close>
        </div>
      </div>
      <div className="mt-5">{children}</div>
      {footer && (
        <div className="mt-6 flex items-center justify-end gap-2">{footer}</div>
      )}
    </>
  );
}

function SourceCard({
  source,
  label,
  hint,
  disabled,
  onPick,
}: {
  source: Source;
  label: string;
  hint: string;
  disabled?: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      disabled={disabled}
      className="disabled:opacity-60 flex items-center gap-3 rounded-lg border border-border px-3.5 py-3 text-left transition-colors hover:border-border-hover hover:bg-bg-surface"
    >
      <SourceMark source={source} size={32} />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-text">{label}</span>
        <span className="block text-xs text-text-muted">{hint}</span>
      </span>
    </button>
  );
}

function GitHubConnect({
  url,
  displayUrl,
  onClose,
}: {
  url: string;
  displayUrl: string;
  onClose: () => void;
}) {
  return (
    <Shell
      step={2}
      title="Connect GitHub"
      footer={
        <button type="button" className={btnPrimary} onClick={onClose}>
          Done
        </button>
      }
    >
      <div className="space-y-5" data-wide>
        <ol className="space-y-4">
          <StepRow n={1} title="Copy the payload URL">
            <div className="mt-2.5 space-y-3">
              <Reveal
                label="Payload URL"
                value={url}
                display={<UrlDisplay url={displayUrl} github />}
              />
            </div>
          </StepRow>
          <StepRow
            n={2}
            title="In your repo on GitHub, open Settings → Webhooks → Add webhook, and paste it."
          />
        </ol>
      </div>
    </Shell>
  );
}

function Steps({ step }: { step: 1 | 2 }) {
  const labels = ['Source', 'Connect'];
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
            {n < labels.length && (
              <span className="h-px w-3 bg-border sm:w-6" />
            )}
          </li>
        );
      })}
    </ol>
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

function GenericConnect({
  url,
  channelName,
}: {
  url: string;
  channelName: string;
}) {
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
      setResult(readWebhookResponse(res.status, await res.text()));
    } catch {
      setResult({
        ok: false,
        error:
          'The request didn’t reach Meza. A proxy, firewall or extension blocked it.',
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-4">
      <Reveal
        label="Webhook URL"
        value={url}
        display={<UrlDisplay url={url} />}
      />
      <div className="relative overflow-hidden rounded-lg border border-border">
        <button
          type="button"
          onClick={copyCurl}
          className={`absolute right-1.5 top-1.5 rounded p-1.5 ${
            copied ? 'text-success' : 'text-text-muted hover:text-text'
          }`}
          aria-label="Copy curl command"
        >
          {copied ? (
            <CheckIcon size={14} weight="bold" aria-hidden="true" />
          ) : (
            <CopyIcon size={14} aria-hidden="true" />
          )}
        </button>
        <pre className="overflow-x-auto bg-bg-base px-4 py-3 font-mono text-[12px] leading-relaxed text-text-muted">
          <span className="text-text">curl</span> -X POST{' '}
          <span className="text-accent">$WEBHOOK_URL</span> \{'\n'}
          {'  '}-H{' '}
          <span className="text-info">"Content-Type: application/json"</span> \
          {'\n'}
          {'  '}-d{' '}
          <span className="text-info">{`'{"content": "Deploy finished ✅"}'`}</span>
        </pre>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          className={btnQuiet}
          onClick={sendTest}
          disabled={sending}
        >
          {sending ? 'Sending…' : 'Send test'}
        </button>
        {result && (
          <p
            aria-live="polite"
            className={`text-xs ${result.ok ? 'text-success' : 'text-error'}`}
          >
            {result.ok ? `Posted to #${channelName}.` : result.error}
          </p>
        )}
      </div>
    </div>
  );
}
