import {
  createWebhook,
  deleteWebhook,
  getApiOrigin,
  listChannelWebhooks,
  listWebhookDeliveries,
  regenerateWebhookSecret,
  regenerateWebhookToken,
  removeWebhookSecret,
  setWebhookIncludeExcerpts,
  updateWebhook,
} from '@meza/core';
import {
  ArrowClockwiseIcon,
  CaretRightIcon,
  CopyIcon,
  PlusIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useState } from 'react';

type WebhookItem = Awaited<ReturnType<typeof listChannelWebhooks>>[number];
type DeliveryItem = Awaited<ReturnType<typeof listWebhookDeliveries>>[number];

interface WebhooksSectionProps {
  serverId: string;
  channelId: string;
}

export function WebhooksSection({ channelId }: WebhooksSectionProps) {
  const [webhooks, setWebhooks] = useState<WebhookItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  // The webhook the open create form shows a URL and secret for.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const loadWebhooks = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await listChannelWebhooks(channelId);
      setWebhooks(result);
    } catch {
      setError('Failed to load webhooks');
    } finally {
      setLoading(false);
    }
  }, [channelId]);

  useEffect(() => {
    loadWebhooks();
  }, [loadWebhooks]);

  // Card and create-form actions patch the list from what the RPC returned
  // rather than refetching it, so expanded cards (and a secret one is
  // showing once) stay mounted. A patch merges into the current entry, so two
  // actions in flight on one webhook don't undo each other.
  const patchWebhook = (id: string, patch: Partial<WebhookItem>) =>
    setWebhooks((ws) => ws.map((w) => (w.id === id ? { ...w, ...patch } : w)));

  // A card that rotates, removes or deletes the secret the create form is
  // still showing closes the form, so nobody copies a dead secret.
  const closeCreateFor = (id: string) => {
    if (id === createdId) {
      setShowCreate(false);
      setCreatedId(null);
    }
  };

  return (
    <div className="max-w-lg space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-text-subtle">
          Webhooks
        </h2>
        {!showCreate && (
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-black hover:bg-accent-hover"
          >
            <PlusIcon size={16} aria-hidden="true" />
            Create Webhook
          </button>
        )}
      </div>

      {showCreate && (
        <CreateWebhookForm
          channelId={channelId}
          onCreated={(created) => {
            setWebhooks((ws) => [...ws, created]);
            setCreatedId(created.id);
          }}
          onWebhookChange={(w) => patchWebhook(w.id, w)}
          onClose={() => {
            setShowCreate(false);
            setCreatedId(null);
          }}
        />
      )}

      {error && <p className="text-sm text-error">{error}</p>}

      {loading ? (
        <div className="space-y-3">
          {[1, 2].map((i) => (
            <div
              key={i}
              className="h-16 animate-pulse rounded-lg bg-bg-surface"
            />
          ))}
        </div>
      ) : webhooks.length === 0 ? (
        <p className="text-sm text-text-muted">
          No webhooks yet. Create one to allow external services to post
          messages to this channel.
        </p>
      ) : (
        <div className="space-y-3">
          {webhooks.map((webhook) => (
            <WebhookCard
              key={webhook.id}
              webhook={webhook}
              onChange={(patch) => patchWebhook(webhook.id, patch)}
              onSecretChange={() => closeCreateFor(webhook.id)}
              onDelete={() => {
                setWebhooks((ws) => ws.filter((w) => w.id !== webhook.id));
                closeCreateFor(webhook.id);
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function CreateWebhookForm({
  channelId,
  onCreated,
  onWebhookChange,
  onClose,
}: {
  channelId: string;
  onCreated: (webhook: WebhookItem) => void;
  onWebhookChange: (webhook: WebhookItem) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [result, setResult] = useState<Awaited<
    ReturnType<typeof createWebhook>
  > | null>(null);
  const [tab, setTab] = useState<'github' | 'generic'>('github');
  const [error, setError] = useState('');

  const handleCreate = async () => {
    setCreating(true);
    setError('');
    try {
      const res = await createWebhook(channelId, name);
      setResult(res);
      onCreated(res.webhook);
    } catch {
      setError('Failed to create webhook');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="rounded-lg border border-border bg-bg-surface p-4 space-y-3">
      {result ? (
        <>
          <p className="text-sm font-medium text-text">Webhook created!</p>
          <WebhookTabs value={tab} onChange={setTab} />
          {tab === 'github' ? (
            <GitHubSetup
              url={result.url}
              secret={result.secret}
              webhook={result.webhook}
              onWebhookChange={(webhook) => {
                setResult({ ...result, webhook });
                onWebhookChange(webhook);
              }}
            />
          ) : (
            <>
              <p className="text-xs text-text-muted">
                Copy the URL below. It won't be shown again.
              </p>
              <CopyField
                value={`${getApiOrigin()}${result.url}`}
                label="Webhook URL"
              />
              <div className="space-y-2 rounded-md border border-border bg-bg-base p-3">
                <p className="text-xs font-medium text-text">Usage</p>
                <p className="text-xs text-text-muted">
                  Send a{' '}
                  <code className="rounded bg-bg-tertiary px-1 py-0.5 text-text">
                    POST
                  </code>{' '}
                  request with a JSON body to the URL above.
                </p>
                <pre className="overflow-x-auto rounded bg-bg-tertiary px-3 py-2 text-xs text-text font-mono leading-relaxed">
                  {`curl -X POST ${getApiOrigin()}${result.url} \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ content: 'Hello from a webhook!' }, null, 2)}'`}
                </pre>
                <details className="group">
                  <summary className="cursor-pointer text-xs text-text-muted hover:text-text">
                    <span className="ml-0.5">All fields</span>
                  </summary>
                  <div className="mt-2 space-y-1 text-xs text-text-muted">
                    <p>
                      <code className="rounded bg-bg-tertiary px-1 py-0.5 text-text">
                        content
                      </code>{' '}
                      — message text (required if no embeds)
                    </p>
                    <p>
                      <code className="rounded bg-bg-tertiary px-1 py-0.5 text-text">
                        username
                      </code>{' '}
                      — override display name
                    </p>
                    <p>
                      <code className="rounded bg-bg-tertiary px-1 py-0.5 text-text">
                        avatar_url
                      </code>{' '}
                      — override avatar (HTTPS only)
                    </p>
                    <p>
                      <code className="rounded bg-bg-tertiary px-1 py-0.5 text-text">
                        embeds
                      </code>{' '}
                      — array of rich embeds (max 10)
                    </p>
                  </div>
                </details>
              </div>
            </>
          )}

          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-black hover:bg-accent-hover"
          >
            Done
          </button>
        </>
      ) : (
        <>
          <div className="space-y-1.5">
            <label
              htmlFor="webhook-name"
              className="block text-xs text-text-muted"
            >
              Name
            </label>
            <input
              ref={(el) => el?.focus()}
              id="webhook-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={80}
              placeholder="e.g. GitHub"
              className="w-full rounded-md border border-border bg-bg-base px-3 py-2 text-sm text-text placeholder:text-text-subtle focus:border-accent focus:outline-none"
            />
          </div>
          {error && <p className="text-xs text-error">{error}</p>}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!name.trim() || creating}
              onClick={handleCreate}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-black hover:bg-accent-hover disabled:opacity-50"
            >
              {creating ? 'Creating...' : 'Create'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md px-3 py-1.5 text-sm text-text-muted hover:text-text"
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function WebhookCard({
  webhook,
  onChange,
  onSecretChange,
  onDelete,
}: {
  webhook: WebhookItem;
  onChange: (patch: Partial<WebhookItem>) => void;
  onSecretChange: () => void;
  onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showToken, setShowToken] = useState<{
    token: string;
    url: string;
  } | null>(null);
  const [showDeliveries, setShowDeliveries] = useState(false);
  const [deliveries, setDeliveries] = useState<DeliveryItem[]>([]);
  const [loadingDeliveries, setLoadingDeliveries] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(webhook.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [secretBusy, setSecretBusy] = useState(false);

  const runSecretAction = async (
    confirmText: string | null,
    action: () => Promise<string | null>,
    failMessage: string,
  ) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setSecretBusy(true);
    setError('');
    try {
      const secret = await action();
      setNewSecret(secret);
      onChange({ hasSigningSecret: secret !== null });
      onSecretChange();
    } catch {
      setError(failMessage);
    } finally {
      setSecretBusy(false);
    }
  };

  const handleRegenerateSecret = () =>
    runSecretAction(
      webhook.hasSigningSecret
        ? 'Regenerate the GitHub secret? Deliveries signed with the current secret will fail until you paste the new one into GitHub.'
        : null,
      () => regenerateWebhookSecret(webhook.id),
      'Failed to generate secret',
    );

  const handleRemoveSecret = () =>
    runSecretAction(
      'Remove the GitHub secret? The GitHub URL will then accept unsigned deliveries from anyone who has it.',
      async () => {
        await removeWebhookSecret(webhook.id);
        return null;
      },
      'Failed to remove secret',
    );

  const handleDelete = async () => {
    if (!window.confirm('Delete this webhook? This cannot be undone.')) return;
    setDeleting(true);
    setError('');
    try {
      await deleteWebhook(webhook.id);
      onDelete();
    } catch {
      setError('Failed to delete webhook');
      setDeleting(false);
    }
  };

  const handleRegenerate = async () => {
    if (
      !window.confirm(
        'Regenerate token? The current URL will stop working immediately.',
      )
    )
      return;
    setRegenerating(true);
    setError('');
    try {
      const res = await regenerateWebhookToken(webhook.id);
      setShowToken({ token: res.token, url: res.url });
    } catch {
      setError('Failed to regenerate token');
    } finally {
      setRegenerating(false);
    }
  };

  const handleSaveEdit = async () => {
    setSaving(true);
    setError('');
    try {
      onChange(await updateWebhook(webhook.id, editName));
      setEditing(false);
    } catch {
      setError('Failed to save webhook');
    } finally {
      setSaving(false);
    }
  };

  const handleLoadDeliveries = async () => {
    if (showDeliveries) {
      setShowDeliveries(false);
      return;
    }
    setLoadingDeliveries(true);
    setError('');
    try {
      const result = await listWebhookDeliveries(webhook.id);
      setDeliveries(result);
      setShowDeliveries(true);
    } catch {
      setError('Failed to load delivery logs');
    } finally {
      setLoadingDeliveries(false);
    }
  };

  const createdDate = webhook.createdAt
    ? new Date(Number(webhook.createdAt.seconds) * 1000).toLocaleDateString()
    : '';

  return (
    <div className="rounded-lg border border-border bg-bg-surface overflow-hidden">
      <button
        type="button"
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-bg-tertiary/30"
        onClick={() => setExpanded(!expanded)}
      >
        <CaretRightIcon
          size={16}
          className={`shrink-0 text-text-muted transition-transform ${expanded ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        <div className="flex h-8 w-8 items-center justify-center rounded-full bg-accent/20 text-accent text-xs font-bold shrink-0">
          {webhook.name.charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0">
          <div className="text-sm font-medium text-text truncate">
            {webhook.name}
          </div>
          <div className="text-xs text-text-muted">Created {createdDate}</div>
        </div>
      </button>

      {expanded && (
        <div className="border-t border-border px-4 py-3 space-y-3">
          {/* Edit name */}
          {editing ? (
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                maxLength={80}
                className="flex-1 rounded-md border border-border bg-bg-base px-2 py-1 text-sm text-text focus:border-accent focus:outline-none"
              />
              <button
                type="button"
                disabled={!editName.trim() || saving}
                onClick={handleSaveEdit}
                className="rounded px-2 py-1 text-xs bg-accent text-black hover:bg-accent-hover disabled:opacity-50"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setEditName(webhook.name);
                }}
                className="rounded px-2 py-1 text-xs text-text-muted hover:text-text"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="text-xs text-accent hover:underline"
            >
              Edit Name
            </button>
          )}

          {error && <p className="text-xs text-error">{error}</p>}

          {/* Show regenerated token */}
          {showToken && (
            <div className="space-y-1">
              <p className="text-xs text-text-muted">
                New token generated. Copy it now — it won't be shown again.
              </p>
              <p className="text-xs font-medium text-text">Webhook URL</p>
              <CopyField
                value={`${getApiOrigin()}${showToken.url}`}
                label="Copy webhook URL"
              />
              <p className="text-xs font-medium text-text">
                GitHub Payload URL
              </p>
              <CopyField
                value={`${getApiOrigin()}${showToken.url}/github`}
                label="Copy GitHub payload URL"
              />
            </div>
          )}

          {/* GitHub signing secret and excerpts */}
          <div className="space-y-2 rounded-md border border-border bg-bg-base p-3 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5">
                <p className="font-medium text-text">GitHub signing secret</p>
                <p className="text-text-muted">
                  {webhook.hasSigningSecret
                    ? 'Deliveries to the GitHub URL must carry a valid X-Hub-Signature-256.'
                    : 'Off. The GitHub URL accepts unsigned deliveries.'}
                </p>
              </div>
              <span
                className={`shrink-0 rounded px-1.5 py-0.5 font-medium ${
                  webhook.hasSigningSecret
                    ? 'bg-success/15 text-success'
                    : 'bg-bg-tertiary text-text-muted'
                }`}
              >
                {webhook.hasSigningSecret ? 'On' : 'Off'}
              </span>
            </div>
            {newSecret && (
              <div className="space-y-1">
                <p className="text-text-muted">
                  New secret. Paste it into the webhook's Secret field in GitHub
                  now — it won't be shown again.
                </p>
                <CopyField value={newSecret} label="Copy secret" />
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={secretBusy}
                onClick={handleRegenerateSecret}
                className="flex items-center gap-1 rounded px-2 py-1 text-text-muted hover:bg-bg-tertiary hover:text-text disabled:opacity-50"
              >
                <ArrowClockwiseIcon size={14} aria-hidden="true" />
                {webhook.hasSigningSecret
                  ? 'Regenerate Secret'
                  : 'Generate Secret'}
              </button>
              {webhook.hasSigningSecret && (
                <button
                  type="button"
                  disabled={secretBusy}
                  onClick={handleRemoveSecret}
                  className="rounded px-2 py-1 text-text-muted hover:bg-bg-tertiary hover:text-text disabled:opacity-50"
                >
                  Remove Secret
                </button>
              )}
            </div>
            <ExcerptsSetting webhook={webhook} onChange={onChange} />
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={regenerating}
              onClick={handleRegenerate}
              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-text-muted hover:text-text hover:bg-bg-tertiary"
            >
              <ArrowClockwiseIcon size={14} aria-hidden="true" />
              {regenerating ? 'Regenerating...' : 'Regenerate Token'}
            </button>
            <button
              type="button"
              onClick={handleLoadDeliveries}
              disabled={loadingDeliveries}
              className="rounded px-2 py-1 text-xs text-text-muted hover:text-text hover:bg-bg-tertiary"
            >
              {loadingDeliveries
                ? 'Loading...'
                : showDeliveries
                  ? 'Hide Logs'
                  : 'Delivery Logs'}
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={handleDelete}
              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-error hover:bg-error/10"
            >
              <TrashIcon size={14} aria-hidden="true" />
              {deleting ? 'Deleting...' : 'Delete'}
            </button>
          </div>

          {/* Delivery logs */}
          {showDeliveries && (
            <div className="space-y-1">
              <h4 className="text-xs font-semibold text-text-subtle uppercase">
                Recent Deliveries
              </h4>
              {deliveries.length === 0 ? (
                <p className="text-xs text-text-muted">No deliveries yet.</p>
              ) : (
                <div className="max-h-48 overflow-y-auto space-y-1">
                  {deliveries.map((d) => (
                    <div
                      key={d.id}
                      className={`flex items-center gap-3 rounded px-2 py-1 text-xs ${
                        d.success ? 'bg-success/10' : 'bg-error/10'
                      }`}
                    >
                      <span
                        className={`shrink-0 font-mono ${d.success ? 'text-success' : 'text-error'}`}
                      >
                        {d.success ? 'OK' : d.errorCode}
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate text-text"
                        title={d.requestBodyPreview}
                      >
                        {d.requestBodyPreview}
                      </span>
                      <span className="shrink-0 text-text-muted">
                        {d.createdAt
                          ? new Date(
                              Number(d.createdAt.seconds) * 1000,
                            ).toLocaleString()
                          : ''}
                      </span>
                      <span className="w-10 shrink-0 text-right text-text-subtle">
                        {d.latencyMs}ms
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function WebhookTabs({
  value,
  onChange,
}: {
  value: 'github' | 'generic';
  onChange: (value: 'github' | 'generic') => void;
}) {
  const tabs = [
    { id: 'generic', label: 'Generic JSON' },
    { id: 'github', label: 'GitHub' },
  ] as const;
  return (
    <div
      role="tablist"
      aria-label="Webhook format"
      className="flex w-fit gap-1 rounded-md bg-bg-base p-1"
    >
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={`rounded px-2.5 py-1 text-xs ${
            value === t.id
              ? 'bg-bg-tertiary font-medium text-text'
              : 'text-text-muted hover:text-text'
          }`}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

/** Setup instructions for pointing a GitHub webhook at this one. */
function GitHubSetup({
  url,
  secret,
  webhook,
  onWebhookChange,
}: {
  url: string;
  secret: string;
  webhook: WebhookItem;
  onWebhookChange: (webhook: WebhookItem) => void;
}) {
  return (
    <>
      <p className="text-xs text-text-muted">
        Copy these into GitHub now. They won't be shown again.
      </p>
      <div className="space-y-1">
        <p className="text-xs font-medium text-text">Payload URL</p>
        <CopyField
          value={`${getApiOrigin()}${url}/github`}
          label="Copy payload URL"
        />
      </div>
      {secret && (
        <div className="space-y-1">
          <p className="text-xs font-medium text-text">Secret</p>
          <CopyField value={secret} label="Copy secret" />
        </div>
      )}
      <div className="space-y-1.5 rounded-md border border-border bg-bg-base p-3 text-xs text-text-muted">
        <p className="font-medium text-text">Set up in GitHub</p>
        <p>Repository or organization → Settings → Webhooks → Add webhook.</p>
        <ol className="list-decimal space-y-1 pl-4">
          <li>Paste the Payload URL and Secret above.</li>
          <li>
            Set Content type to{' '}
            <code className="rounded bg-bg-tertiary px-1 py-0.5 text-text">
              application/json
            </code>
            .
          </li>
          <li>
            Choose “Let me select individual events”: Pushes, Pull requests,
            Issues, Issue comments, Pull request reviews, Releases, Workflow
            runs, Branch or tag creation, Branch or tag deletion, Stars. Other
            events are accepted and ignored.
          </li>
        </ol>
        <ExcerptsSetting webhook={webhook} onChange={onWebhookChange} />
      </div>
    </>
  );
}

/**
 * The per-webhook opt-in for issue, PR, comment, review and release body
 * excerpts, shown with the note that webhook messages aren't end-to-end
 * encrypted.
 */
function ExcerptsSetting({
  webhook,
  onChange,
}: {
  webhook: WebhookItem;
  onChange: (webhook: WebhookItem) => void;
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
      setError('Failed to save');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-1.5 border-t border-border pt-2">
      <p className="text-warning">
        Webhook messages are not end-to-end encrypted: the server stores them
        readable.
      </p>
      <div className="flex items-center justify-between gap-3">
        <span id={labelId} className="text-text">
          Include issue and pull request text
          <span className="block text-text-muted">
            Excerpts of descriptions, comments, reviews and release notes. Off
            keeps that text off the server; titles and commit messages are
            always shown.
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={value}
          aria-labelledby={labelId}
          disabled={saving}
          onClick={toggle}
          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:opacity-50 ${
            value ? 'bg-accent' : 'bg-bg-surface'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              value ? 'translate-x-4.5' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>
      {error && <p className="text-error">{error}</p>}
    </div>
  );
}

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex items-center gap-2">
      <code className="flex-1 rounded bg-bg-tertiary px-2 py-1 text-xs text-text font-mono truncate">
        {value}
      </code>
      <button
        type="button"
        onClick={handleCopy}
        className="shrink-0 rounded p-1 text-text-muted hover:text-text hover:bg-bg-tertiary"
        title={label}
      >
        {copied ? (
          <span className="text-xs text-success">Copied!</span>
        ) : (
          <CopyIcon size={16} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
