import {
  deleteWebhook,
  getApiOrigin,
  listWebhookDeliveries,
  regenerateWebhookSecret,
  regenerateWebhookToken,
  removeWebhookSecret,
  sendTestWebhookMessage,
  setWebhookIncludeExcerpts,
  updateWebhook,
  type Webhook,
} from '@meza/core';
import {
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  CaretDownIcon,
  ChatCircleIcon,
  LinkSimpleIcon,
  LockSimpleOpenIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  ShieldCheckIcon,
  TrashIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { showMessageInChat } from '../../spaces/showInChat.ts';
import {
  btnDanger,
  btnGhost,
  btnPrimary,
  btnQuiet,
  type Delivery,
  DeliveryIcon,
  Pulse,
  Reveal,
  SourceChip,
  StatusText,
  sourceOf,
  toDelivery,
  UrlDisplay,
  useNow,
} from './atoms.tsx';
import {
  countOutcomes,
  deliveryEvent,
  describeDelivery,
  type Filter,
  failureStreak,
  groupByDay,
  matchesFilter,
  type Outcome,
  responseLabel,
  type Source,
  webhookHealth,
  webhookUrls,
} from './describe.ts';
import { AvatarPicker, useWebhookAvatar } from './useWebhookAvatar.tsx';

/** How many deliveries the server keeps per webhook. */
const DELIVERY_HISTORY = 25;

type Tab = 'activity' | 'settings';

export function WebhookDetail({
  webhook,
  onBack,
  onChange,
  onDeleted,
}: {
  webhook: Webhook;
  onBack: () => void;
  onChange: (patch: Partial<Webhook>) => void;
  onDeleted: () => void;
}) {
  const source = sourceOf(webhook);
  const now = useNow();
  const [tab, setTab] = useState<Tab>('activity');
  const [deliveries, setDeliveries] = useState<Delivery[]>(() =>
    webhook.recentDeliveries.map(toDelivery),
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const ds = await listWebhookDeliveries(webhook.id, DELIVERY_HISTORY);
      setDeliveries(ds.map(toDelivery));
    } catch {
      setLoadError('Couldn’t load deliveries.');
    } finally {
      setLoading(false);
    }
  }, [webhook.id]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const sendTest = async () => {
    setTesting(true);
    setTestError('');
    try {
      const d = toDelivery(await sendTestWebhookMessage(webhook.id));
      setDeliveries((ds) => [d, ...ds].slice(0, DELIVERY_HISTORY));
      setTab('activity');
    } catch (e) {
      setTestError(
        e instanceof Error && /rate|exhausted/i.test(e.message)
          ? 'Too many messages this minute. Try again shortly.'
          : 'Couldn’t send a test message.',
      );
    } finally {
      setTesting(false);
    }
  };

  const testButton = (label: string, className = btnQuiet) => (
    <button
      type="button"
      className={className}
      onClick={sendTest}
      disabled={testing}
    >
      <PaperPlaneTiltIcon size={14} aria-hidden="true" />
      {testing ? 'Sending…' : label}
    </button>
  );

  return (
    <div className="space-y-6">
      <button
        type="button"
        onClick={onBack}
        className="-ml-1 flex items-center gap-1.5 text-sm text-text-muted hover:text-text"
      >
        <ArrowLeftIcon size={16} aria-hidden="true" />
        Webhooks
      </button>
      <div className="flex items-start justify-between gap-3">
        <IdentityHeader
          webhook={webhook}
          source={source}
          deliveries={deliveries}
          now={now}
          onChange={onChange}
        />
        <button
          type="button"
          className={`${btnQuiet} shrink-0`}
          onClick={sendTest}
          disabled={testing}
          aria-label="Send test"
        >
          <PaperPlaneTiltIcon size={14} aria-hidden="true" />
          <span className="hidden sm:inline">
            {testing ? 'Sending…' : 'Send test'}
          </span>
        </button>
      </div>
      {testError && (
        <p className="text-sm text-error" role="alert">
          {testError}
        </p>
      )}
      <Tabs active={tab} onChange={setTab} />
      {tab === 'activity' ? (
        <div className="space-y-5">
          <Diagnosis
            deliveries={deliveries}
            testButton={testButton('Send test', btnGhost)}
            onOpenSettings={() => setTab('settings')}
          />
          {deliveries.length > 0 && (
            <Summary deliveries={deliveries} now={now} />
          )}
          <Activity
            channelId={webhook.channelId}
            source={source}
            deliveries={deliveries}
            loading={loading}
            loadError={loadError}
            now={now}
            onRefresh={refresh}
            testButton={testButton('Send test message')}
          />
        </div>
      ) : (
        <SettingsList
          webhook={webhook}
          source={source}
          onChange={onChange}
          onDeleted={onDeleted}
        />
      )}
    </div>
  );
}

/* ───────── header ───────── */

function IdentityHeader({
  webhook,
  source,
  deliveries,
  now,
  onChange,
}: {
  webhook: Webhook;
  source: Source;
  deliveries: Delivery[];
  now: number;
  onChange: (patch: Partial<Webhook>) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(webhook.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const avatar = useWebhookAvatar(async (url) => {
    setError('');
    try {
      onChange(await updateWebhook(webhook.id, undefined, url));
    } catch {
      setError('Couldn’t save the avatar.');
    }
  });

  const save = async () => {
    const next = name.trim();
    if (!next || next === webhook.name) {
      setEditing(false);
      setName(webhook.name);
      return;
    }
    setSaving(true);
    setError('');
    try {
      onChange(await updateWebhook(webhook.id, next));
      setEditing(false);
    } catch {
      setError('Couldn’t rename the webhook.');
    } finally {
      setSaving(false);
    }
  };

  const created = webhook.createdAt
    ? new Date(Number(webhook.createdAt.seconds) * 1000).toLocaleDateString(
        undefined,
        { month: 'short', day: 'numeric', year: 'numeric' },
      )
    : '';

  return (
    <div className="flex min-w-0 items-center gap-4">
      <AvatarPicker
        avatar={avatar}
        source={source}
        avatarUrl={webhook.avatarUrl}
        size={56}
      />
      <div className="min-w-0 flex-1 space-y-1">
        {editing ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <input
              // biome-ignore lint/a11y/noAutofocus: opened by pressing the name
              autoFocus
              aria-label="Webhook name"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setEditing(false);
                  setName(webhook.name);
                }
              }}
              className="min-w-0 flex-1 rounded-md border border-accent/60 bg-bg-base px-2 py-1 text-lg font-semibold text-text-primary outline-none ring-2 ring-accent/15"
            />
            <button
              type="submit"
              className={btnPrimary}
              disabled={saving || !name.trim()}
            >
              Save
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => {
              setName(webhook.name);
              setEditing(true);
            }}
            className="group flex max-w-full items-center gap-2 text-left"
            aria-label={`Rename ${webhook.name}`}
          >
            <span className="truncate text-lg font-semibold text-text-primary">
              {webhook.name}
            </span>
            <PencilSimpleIcon
              size={15}
              className="shrink-0 text-text-subtle group-hover:text-text"
              aria-hidden="true"
            />
          </button>
        )}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-muted">
          <SourceChip source={source} />
          <StatusText deliveries={deliveries} now={now} />
          {created && (
            <span className="hidden text-text-subtle sm:inline">
              · Added {created}
            </span>
          )}
        </div>
        {(error || avatar.error) && (
          <p className="text-xs text-error">{error || avatar.error}</p>
        )}
      </div>
    </div>
  );
}

function Tabs({
  active,
  onChange,
}: {
  active: Tab;
  onChange: (t: Tab) => void;
}) {
  return (
    <div className="flex gap-5 border-b border-border text-sm" role="tablist">
      {(['activity', 'settings'] as const).map((t) => (
        <button
          type="button"
          role="tab"
          aria-selected={t === active}
          key={t}
          onClick={() => onChange(t)}
          className={`-mb-px border-b-2 pb-2.5 capitalize transition-colors ${
            t === active
              ? 'border-accent font-medium text-text'
              : 'border-transparent text-text-muted hover:text-text'
          }`}
        >
          {t}
        </button>
      ))}
    </div>
  );
}

/* ───────── activity ───────── */

function Diagnosis({
  deliveries,
  testButton,
  onOpenSettings,
}: {
  deliveries: Delivery[];
  testButton: ReactNode;
  onOpenSettings: () => void;
}) {
  if (webhookHealth(deliveries) !== 'failing') return null;
  const f = deliveries.find((x) => x.outcome === 'failed') as Delivery;
  const ds = describeDelivery(f);
  const n = failureStreak(deliveries);
  const secretFix =
    f.code === 'invalid_signature' || f.code === 'signature_required';
  const fixInSettings = secretFix || f.code === 'invalid_token';
  return (
    <div
      className="flex gap-3 rounded-lg border border-error/30 bg-error/[0.07] p-4"
      role="alert"
    >
      <WarningCircleIcon
        size={20}
        weight="fill"
        className="mt-px shrink-0 text-error"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-sm font-medium text-text">
          {n > 1
            ? `The last ${n} deliveries failed: ${ds.title.toLowerCase()}`
            : `The last delivery failed: ${ds.title.toLowerCase()}`}
        </div>
        <p className="text-xs text-text-muted">
          {ds.detail} {ds.hint}
        </p>
        <div className="flex flex-wrap gap-2 pt-1.5">
          {fixInSettings && (
            <button type="button" className={btnQuiet} onClick={onOpenSettings}>
              {secretFix ? (
                <ShieldCheckIcon size={14} aria-hidden="true" />
              ) : (
                <LinkSimpleIcon size={14} aria-hidden="true" />
              )}
              {secretFix ? 'Signing secret' : 'New URL'}
            </button>
          )}
          {testButton}
        </div>
      </div>
    </div>
  );
}

function Summary({ deliveries, now }: { deliveries: Delivery[]; now: number }) {
  const c = countOutcomes(deliveries);
  const stats: [string, number, string][] = [
    ['Posted', c.posted, 'bg-success'],
    ['Skipped', c.skipped, 'bg-text-subtle'],
    ['Failed', c.failed, 'bg-error'],
  ];
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 rounded-lg bg-bg-surface px-4 py-3.5">
      <div className="flex gap-6">
        {stats.map(([l, n, dot]) => (
          <div key={l}>
            <div className="text-lg font-semibold tabular-nums text-text-primary">
              {n}
            </div>
            <div className="flex items-center gap-1.5 text-xs text-text-muted">
              <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
              {l}
            </div>
          </div>
        ))}
      </div>
      <div className="space-y-1 text-right">
        <Pulse
          deliveries={deliveries}
          slots={DELIVERY_HISTORY}
          tall
          now={now}
        />
        <div className="text-[11px] text-text-subtle">
          Last {DELIVERY_HISTORY} deliveries
        </div>
      </div>
    </div>
  );
}

const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['posted', 'Posted'],
  ['skipped', 'Skipped'],
  ['failed', 'Failed'],
];

function Activity({
  channelId,
  source,
  deliveries,
  loading,
  loadError,
  now,
  onRefresh,
  testButton,
}: {
  channelId: string;
  source: Source;
  deliveries: Delivery[];
  loading: boolean;
  loadError: string;
  now: number;
  onRefresh: () => void;
  testButton: ReactNode;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  // The newest failure starts open while the webhook is failing.
  const [open, setOpen] = useState<string | null>(() =>
    webhookHealth(deliveries) === 'failing'
      ? (deliveries.find((d) => d.outcome === 'failed')?.id ?? null)
      : null,
  );

  if (deliveries.length === 0)
    return loading ? (
      <div className="h-24 animate-pulse rounded-lg bg-bg-surface" />
    ) : (
      <NoDeliveries source={source} testButton={testButton} error={loadError} />
    );

  const shown = deliveries.filter((d) => matchesFilter(d.outcome, filter));
  const groups = groupByDay(shown, (d) => d.at, now);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1">
          {FILTERS.map(([f, label]) => (
            <button
              type="button"
              aria-pressed={f === filter}
              key={f}
              onClick={() => setFilter(f)}
              className={`rounded-full px-2.5 py-1 text-xs transition-colors ${
                f === filter
                  ? 'bg-bg-tertiary font-medium text-text'
                  : 'text-text-muted hover:text-text'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={btnGhost}
          onClick={onRefresh}
          disabled={loading}
          aria-label="Refresh"
        >
          <ArrowClockwiseIcon
            size={14}
            className={loading ? 'animate-spin' : ''}
            aria-hidden="true"
          />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>
      {loadError && <p className="text-xs text-error">{loadError}</p>}
      {groups.length === 0 ? (
        <p className="px-2 py-6 text-center text-sm text-text-muted">
          No {filter === 'skipped' ? 'skipped' : filter} deliveries among the
          last {deliveries.length}.
        </p>
      ) : (
        groups.map((g) => (
          <section key={g.label}>
            <h4 className="px-2 pb-1 text-[11px] font-medium text-text-subtle">
              {g.label}
            </h4>
            <ul>
              {g.items.map((d) => (
                <DeliveryRow
                  key={d.id}
                  channelId={channelId}
                  d={d}
                  open={open === d.id}
                  onToggle={() => setOpen(open === d.id ? null : d.id)}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

const OUTCOME_ICON_BG: Record<Outcome, string> = {
  posted: 'bg-success/12 text-success',
  ignored: 'bg-bg-tertiary text-text-subtle',
  failed: 'bg-error/12 text-error',
  test: 'bg-info/12 text-info',
};

function DeliveryRow({
  channelId,
  d,
  open,
  onToggle,
}: {
  channelId: string;
  d: Delivery;
  open: boolean;
  onToggle: () => void;
}) {
  const ds = describeDelivery(d);
  const event = deliveryEvent(d.summary);
  const isBody = d.summary.startsWith('{') || d.summary.startsWith('[');
  const facts: [string, string][] = [
    ['Response', responseLabel(d)],
    ['Took', `${d.latencyMs} ms`],
  ];
  if (d.sourceIp) facts.push(['From', d.sourceIp]);
  if (isBody) facts.push(['Body', d.summary]);
  else if (event) facts.push(['Event', event]);
  const time = new Date(d.at).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });

  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="group flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-bg-surface"
      >
        <span
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${OUTCOME_ICON_BG[d.outcome]}`}
        >
          <DeliveryIcon icon={ds.icon} />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={`block truncate text-sm ${d.outcome === 'ignored' ? 'text-text-muted' : 'text-text'}`}
          >
            {ds.title}
          </span>
          {ds.detail && (
            <span className="block truncate text-xs text-text-muted">
              {ds.detail}
            </span>
          )}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-text-subtle">
          {time}
        </span>
        <CaretDownIcon
          size={12}
          className={`shrink-0 text-text-subtle transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div className="mb-2 ml-12 mr-2 grid grid-cols-2 gap-x-6 gap-y-2 rounded-md bg-bg-surface px-3.5 py-3 text-xs sm:grid-cols-4">
          {facts.map(([k, v]) => (
            <div key={k} className={k === 'Body' ? 'col-span-full' : ''}>
              <div className="text-text-subtle">{k}</div>
              <div
                className={`text-text ${k === 'Body' ? 'break-all font-mono text-[11.5px]' : 'truncate'}`}
              >
                {v}
              </div>
            </div>
          ))}
          {ds.hint && (
            <div className="col-span-full border-t border-border pt-2 text-text-muted">
              {ds.hint}
            </div>
          )}
          {d.messageId && (
            <button
              type="button"
              onClick={() => showMessageInChat(channelId, d.messageId)}
              className="col-span-full w-fit text-accent hover:underline"
            >
              Jump to message
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function NoDeliveries({
  source,
  testButton,
  error,
}: {
  source: Source;
  testButton: ReactNode;
  error: string;
}) {
  return (
    <div className="rounded-lg border border-dashed border-border px-5 py-8 text-center">
      <span className="relative mx-auto mb-3 flex h-8 w-8 items-center justify-center">
        <span className="absolute h-8 w-8 animate-ping rounded-full bg-text-muted/15" />
        <span className="relative h-2.5 w-2.5 rounded-full bg-text-muted" />
      </span>
      <h4 className="text-sm font-medium text-text">Nothing has arrived yet</h4>
      <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-text-muted">
        Meza logs every request that reaches it, including rejected ones. If{' '}
        {source === 'github' ? 'GitHub’s Recent Deliveries tab' : 'your sender'}{' '}
        shows errors but nothing appears here, the request is being stopped
        before Meza: check the URL, or your server’s proxy.
      </p>
      {error && <p className="mt-2 text-xs text-error">{error}</p>}
      <div className="mt-4 flex justify-center gap-2">{testButton}</div>
    </div>
  );
}

/* ───────── settings ───────── */

function SettingRow({
  icon,
  title,
  detail,
  action,
  children,
}: {
  icon: ReactNode;
  title: ReactNode;
  detail: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="px-4 py-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 gap-3">
          <span className="mt-0.5 shrink-0 text-text-muted">{icon}</span>
          <div className="min-w-0">
            <div className="text-sm text-text">{title}</div>
            <div className="mt-0.5 text-xs text-text-muted">{detail}</div>
          </div>
        </div>
        {action && (
          <div className="flex shrink-0 gap-2 pl-7 sm:pl-0">{action}</div>
        )}
      </div>
      {children && <div className="mt-3 pl-7">{children}</div>}
    </div>
  );
}

/** An inline "are you sure" in place of window.confirm. */
function Confirm({
  text,
  confirmLabel,
  busy,
  danger = false,
  onConfirm,
  onCancel,
}: {
  text: string;
  confirmLabel: string;
  busy: boolean;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className={`space-y-2.5 rounded-md border px-3 py-2.5 ${danger ? 'border-error/30 bg-error/[0.06]' : 'border-warning/30 bg-warning/[0.06]'}`}
      role="alertdialog"
      aria-label={confirmLabel}
    >
      <p className="text-xs text-text">{text}</p>
      <div className="flex gap-2">
        <button
          type="button"
          className={danger ? btnDanger : btnQuiet}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? 'Working…' : confirmLabel}
        </button>
        <button
          type="button"
          className={btnGhost}
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

type Pending = 'url' | 'rotate' | 'remove' | 'delete' | null;

function SettingsList({
  webhook,
  source,
  onChange,
  onDeleted,
}: {
  webhook: Webhook;
  source: Source;
  onChange: (patch: Partial<Webhook>) => void;
  onDeleted: () => void;
}) {
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [newUrl, setNewUrl] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState<string | null>(null);

  const run = async (action: () => Promise<void>, fail: string) => {
    setBusy(true);
    setError('');
    try {
      await action();
      setPending(null);
    } catch {
      setError(fail);
    } finally {
      setBusy(false);
    }
  };

  const regenerateUrl = () =>
    run(async () => {
      const res = await regenerateWebhookToken(webhook.id);
      setNewUrl(res.url);
    }, 'Couldn’t generate a new URL.');

  const rotateSecret = () =>
    run(async () => {
      setNewSecret(await regenerateWebhookSecret(webhook.id));
      onChange({ hasSigningSecret: true });
    }, 'Couldn’t generate a secret.');

  const removeSecret = () =>
    run(async () => {
      await removeWebhookSecret(webhook.id);
      setNewSecret(null);
      onChange({ hasSigningSecret: false });
    }, 'Couldn’t remove the secret.');

  const remove = () =>
    run(async () => {
      await deleteWebhook(webhook.id);
      onDeleted();
    }, 'Couldn’t delete the webhook.');

  const urls = newUrl ? webhookUrls(getApiOrigin(), newUrl) : null;
  const signed = webhook.hasSigningSecret;

  return (
    <div className="space-y-6">
      {error && (
        <p className="text-sm text-error" role="alert">
          {error}
        </p>
      )}
      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-bg-surface">
        <SettingRow
          icon={<LinkSimpleIcon size={18} aria-hidden="true" />}
          title="Webhook URL"
          detail="Only shown when it’s created. A new one stops the old URL at once."
          action={
            pending !== 'url' && (
              <button
                type="button"
                className={btnQuiet}
                onClick={() => setPending('url')}
              >
                <ArrowClockwiseIcon size={14} aria-hidden="true" />
                New URL
              </button>
            )
          }
        >
          {pending === 'url' && (
            <Confirm
              text="The current URL stops working immediately. Anything still using it will fail until you update it."
              confirmLabel="Generate new URL"
              busy={busy}
              onConfirm={regenerateUrl}
              onCancel={() => setPending(null)}
            />
          )}
          {urls && pending !== 'url' && (
            <div className="space-y-3">
              {source === 'github' ? (
                <Reveal
                  label="New payload URL"
                  value={urls.github}
                  display={<UrlDisplay url={urls.generic} github />}
                  hint="Paste it into GitHub now"
                />
              ) : (
                <Reveal
                  label="New webhook URL"
                  value={urls.generic}
                  display={<UrlDisplay url={urls.generic} />}
                  hint="Only shown now"
                />
              )}
            </div>
          )}
        </SettingRow>
        {source === 'github' && (
          <SettingRow
            icon={
              <ShieldCheckIcon
                size={18}
                weight={signed ? 'fill' : 'regular'}
                className={signed ? 'text-success' : 'text-text-muted'}
                aria-hidden="true"
              />
            }
            title={
              <span className="flex items-center gap-2">
                Signing secret
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    signed
                      ? 'bg-success/15 text-success'
                      : 'bg-bg-tertiary text-text-muted'
                  }`}
                >
                  {signed ? 'Required' : 'Off'}
                </span>
              </span>
            }
            detail={
              signed
                ? 'Deliveries without GitHub’s signature are rejected.'
                : 'Optional. GitHub signs each delivery with it, so a leaked URL alone can’t post.'
            }
            action={
              pending !== 'rotate' &&
              pending !== 'remove' && (
                <>
                  <button
                    type="button"
                    className={btnQuiet}
                    onClick={() =>
                      signed ? setPending('rotate') : rotateSecret()
                    }
                    disabled={busy}
                  >
                    {signed ? 'Rotate' : 'Generate'}
                  </button>
                  {signed && (
                    <button
                      type="button"
                      className={btnGhost}
                      onClick={() => setPending('remove')}
                    >
                      Remove
                    </button>
                  )}
                </>
              )
            }
          >
            {pending === 'rotate' && (
              <Confirm
                text="Deliveries signed with the current secret will fail until you paste the new one into GitHub."
                confirmLabel="Rotate secret"
                busy={busy}
                onConfirm={rotateSecret}
                onCancel={() => setPending(null)}
              />
            )}
            {pending === 'remove' && (
              <Confirm
                text="The GitHub URL will then accept unsigned deliveries from anyone who has it."
                confirmLabel="Remove secret"
                busy={busy}
                danger
                onConfirm={removeSecret}
                onCancel={() => setPending(null)}
              />
            )}
            {newSecret && !pending && (
              <Reveal
                label="New secret"
                value={newSecret}
                secret
                hint="Paste it into GitHub’s Secret field now"
              />
            )}
          </SettingRow>
        )}
        {source === 'github' && (
          <ExcerptsSetting webhook={webhook} onChange={onChange} />
        )}
      </div>
      <div className="flex items-center gap-2 text-xs text-text-subtle">
        <LockSimpleOpenIcon size={14} className="shrink-0" aria-hidden="true" />
        Webhook messages are stored readable by the server, unlike the rest of
        this channel.
      </div>
      <div className="space-y-3 rounded-lg border border-error/25 px-4 py-3.5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="flex-1">
            <div className="text-sm text-text">Delete webhook</div>
            <div className="text-xs text-text-muted">
              Its URL stops working. Messages it already posted stay.
            </div>
          </div>
          {pending !== 'delete' && (
            <button
              type="button"
              className={btnDanger}
              onClick={() => setPending('delete')}
            >
              <TrashIcon size={14} aria-hidden="true" />
              Delete
            </button>
          )}
        </div>
        {pending === 'delete' && (
          <Confirm
            text={`Delete “${webhook.name}”? This can’t be undone.`}
            confirmLabel="Delete webhook"
            busy={busy}
            danger
            onConfirm={remove}
            onCancel={() => setPending(null)}
          />
        )}
      </div>
    </div>
  );
}

/**
 * The per-webhook opt-in for issue, PR, comment, review and release body
 * excerpts.
 */
function ExcerptsSetting({
  webhook,
  onChange,
}: {
  webhook: Webhook;
  onChange: (patch: Partial<Webhook>) => void;
}) {
  const value = webhook.includeExcerpts;
  const labelId = `excerpts-${webhook.id}`;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const toggle = async () => {
    setSaving(true);
    setError('');
    try {
      onChange(await setWebhookIncludeExcerpts(webhook.id, !value));
    } catch {
      setError('Couldn’t save.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingRow
      icon={<ChatCircleIcon size={18} aria-hidden="true" />}
      title={<span id={labelId}>Include issue and pull request text</span>}
      detail={
        <>
          Excerpts of descriptions, comments, reviews and release notes. Off
          keeps that text off the server; titles and commit messages are always
          shown.
          {error && <span className="block text-error">{error}</span>}
        </>
      }
      action={
        <button
          type="button"
          role="switch"
          aria-checked={value}
          aria-labelledby={labelId}
          disabled={saving}
          onClick={toggle}
          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:opacity-50 ${
            value ? 'bg-accent' : 'bg-bg-hover'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              value ? 'translate-x-4.5' : 'translate-x-0.5'
            }`}
          />
        </button>
      }
    />
  );
}
