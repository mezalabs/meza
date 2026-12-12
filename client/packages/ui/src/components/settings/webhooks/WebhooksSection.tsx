import { listChannelWebhooks, useChannelStore, type Webhook } from '@meza/core';
import { CaretRightIcon, PlusIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMobile } from '../../../hooks/useMobile.ts';
import {
  btnPrimary,
  Pulse,
  SourceChip,
  SourceMark,
  StatusText,
  sourceOf,
  toDelivery,
  useNow,
} from './atoms.tsx';
import { CreateWebhookDialog } from './CreateWebhookDialog.tsx';
import { WebhookDetail } from './WebhookDetail.tsx';

interface WebhooksSectionProps {
  serverId: string;
  channelId: string;
}

/** Channel settings → Webhooks: the list, a webhook's page, and creating one. */
export function WebhooksSection({ serverId, channelId }: WebhooksSectionProps) {
  const isMobile = useMobile();
  const channelName = useChannelStore(
    (s) => s.byServer[serverId]?.find((c) => c.id === channelId)?.name ?? '',
  );
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setError('');
    try {
      setWebhooks(await listChannelWebhooks(channelId));
    } catch {
      setError('Couldn’t load webhooks.');
    } finally {
      setLoading(false);
    }
  }, [channelId]);

  useEffect(() => {
    setLoading(true);
    setOpenId(null);
    load();
  }, [load]);

  const open = webhooks.find((w) => w.id === openId);

  if (open)
    return (
      <div className="max-w-2xl">
        <WebhookDetail
          key={open.id}
          webhook={open}
          onBack={() => {
            setOpenId(null);
            load();
          }}
          onChange={(patch) =>
            setWebhooks((ws) =>
              ws.map((w) => (w.id === open.id ? { ...w, ...patch } : w)),
            )
          }
          onDeleted={() => {
            setWebhooks((ws) => ws.filter((w) => w.id !== open.id));
            setOpenId(null);
          }}
        />
      </div>
    );

  return (
    <div className="max-w-2xl space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          {/* On phones the settings header already names the page. */}
          {!isMobile && (
            <h2 className="text-lg font-semibold text-text-primary">
              Webhooks
            </h2>
          )}
          <p className="text-xs text-text-subtle">
            Webhook messages aren’t end-to-end encrypted.
          </p>
        </div>
        {webhooks.length > 0 && (
          <button
            type="button"
            className={`${btnPrimary} shrink-0`}
            onClick={() => setCreating(true)}
          >
            <PlusIcon size={16} weight="bold" aria-hidden="true" />
            <span className="hidden sm:inline">New webhook</span>
            <span className="sm:hidden">New</span>
          </button>
        )}
      </div>

      {error && (
        <p className="text-sm text-error" role="alert">
          {error}
        </p>
      )}

      {loading ? (
        <div className="space-y-px overflow-hidden rounded-lg border border-border">
          {[1, 2].map((i) => (
            <div key={i} className="h-[68px] animate-pulse bg-bg-surface" />
          ))}
        </div>
      ) : webhooks.length === 0 ? (
        !error && <EmptyState onCreate={() => setCreating(true)} />
      ) : (
        <WebhookList webhooks={webhooks} onOpen={setOpenId} />
      )}

      <CreateWebhookDialog
        open={creating}
        channelId={channelId}
        channelName={channelName}
        onCreated={(w) => setWebhooks((ws) => [...ws, w])}
        onClose={() => {
          setCreating(false);
          load();
        }}
      />
    </div>
  );
}

function WebhookList({
  webhooks,
  onOpen,
}: {
  webhooks: Webhook[];
  onOpen: (id: string) => void;
}) {
  const now = useNow();
  const rows = useMemo(
    () =>
      webhooks.map((w) => ({
        w,
        deliveries: w.recentDeliveries.map(toDelivery),
      })),
    [webhooks],
  );
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-bg-surface">
      {rows.map(({ w, deliveries }) => (
        <li key={w.id}>
          <button
            type="button"
            onClick={() => onOpen(w.id)}
            className="group flex w-full items-center gap-3.5 px-4 py-3.5 text-left transition-colors hover:bg-bg-elevated"
          >
            <SourceMark source={sourceOf(w)} avatarUrl={w.avatarUrl} />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-medium text-text">
                  {w.name}
                </span>
                <SourceChip source={sourceOf(w)} />
              </div>
              <div className="text-xs">
                <StatusText deliveries={deliveries} now={now} />
              </div>
            </div>
            <div className="hidden sm:block">
              <Pulse deliveries={deliveries} now={now} />
            </div>
            <CaretRightIcon
              size={16}
              className="shrink-0 text-text-subtle group-hover:text-text-muted"
              aria-hidden="true"
            />
          </button>
        </li>
      ))}
    </ul>
  );
}

function EmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center gap-4 rounded-lg border border-dashed border-border px-6 py-10">
      <div className="flex gap-2" title="GitHub and JSON">
        <SourceMark source="github" size={28} />
        <SourceMark source="generic" size={28} />
      </div>
      <button type="button" className={btnPrimary} onClick={onCreate}>
        <PlusIcon size={16} weight="bold" aria-hidden="true" />
        Add webhook
      </button>
    </div>
  );
}
