import {
  decryptSpaceAttachment,
  describeSpaceError,
  namesForDangerCheck,
  resolveSpaceEntries,
  type SpaceEntry,
  type SpaceRef,
  useToastStore,
} from '@meza/core';
import {
  DownloadSimpleIcon,
  FileIcon,
  FolderOpenIcon,
  LinkBreakIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useMobile } from '../../hooks/useMobile.ts';
import { useDangerousDownloadStore } from '../../stores/dangerousDownload.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import { openSpacePane } from '../../stores/tiling.ts';
import { isDangerousFile } from '../../utils/dangerousFiles.ts';

// --- Batched resolution ---------------------------------------------------------------
// A history page can hold many shares; collect every reference requested in
// the same tick and resolve them per channel in one call.

type Waiter = (m: Map<string, SpaceEntry | null>) => void;
const pending = new Map<string, { ids: Set<string>; waiters: Waiter[] }>();
let scheduled = false;

function flush() {
  scheduled = false;
  const batches = [...pending.entries()];
  pending.clear();
  for (const [channelId, { ids, waiters }] of batches) {
    resolveSpaceEntries(channelId, [...ids])
      .then((m) => {
        for (const w of waiters) w(m);
      })
      .catch(() => {
        // Leave the cards in their loading state rather than claiming the
        // files are gone; they retry on the next render.
      });
  }
}

function requestEntries(
  channelId: string,
  ids: string[],
): Promise<Map<string, SpaceEntry | null>> {
  return new Promise((resolve) => {
    let b = pending.get(channelId);
    if (!b) {
      b = { ids: new Set(), waiters: [] };
      pending.set(channelId, b);
    }
    for (const id of ids) b.ids.add(id);
    b.waiters.push(resolve);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
  });
}

function formatSize(bytes: bigint): string {
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Files shared from the channel's Space. Each card shows the live entry
 * (current name, current place); a removed file reads "File no longer
 * available". Shares never reach outside their channel.
 */
export function SpaceRefCards({
  channelId,
  refs,
}: {
  channelId: string;
  refs: SpaceRef[];
}) {
  const [entries, setEntries] = useState<Map<string, SpaceEntry | null> | null>(
    null,
  );
  const key = refs.map((r) => r.e).join(',');

  useEffect(() => {
    let cancelled = false;
    requestEntries(channelId, key.split(',')).then((m) => {
      if (!cancelled) setEntries(m);
    });
    return () => {
      cancelled = true;
    };
  }, [channelId, key]);

  return (
    <div className="mt-1 flex flex-col gap-1" data-testid="space-ref-cards">
      {refs.map((r) => (
        <SpaceRefCard
          key={r.e}
          channelId={channelId}
          ref_={r}
          entry={entries ? (entries.get(r.e) ?? null) : undefined}
        />
      ))}
    </div>
  );
}

function SpaceRefCard({
  channelId,
  ref_,
  entry,
}: {
  channelId: string;
  ref_: SpaceRef;
  /** undefined while resolving; null when gone or not viewable */
  entry: SpaceEntry | null | undefined;
}) {
  const isMobile = useMobile();
  const addToast = useToastStore((s) => s.addToast);
  const box =
    'flex max-w-sm items-center gap-3 rounded-lg border border-border bg-bg-surface px-3 py-2';

  if (entry === undefined) {
    return (
      <div className={box} aria-busy="true">
        <FileIcon size={28} className="text-text-subtle" aria-hidden="true" />
        <span className="truncate text-sm text-text-muted">
          {ref_.n || 'File'}
        </span>
      </div>
    );
  }
  if (entry === null || !entry.attachment) {
    return (
      <div className={box} data-testid="space-ref-unavailable">
        <LinkBreakIcon
          size={28}
          className="text-text-subtle"
          aria-hidden="true"
        />
        <span className="text-sm text-text-muted">
          File no longer available
        </span>
      </div>
    );
  }

  const att = entry.attachment;
  const download = () => {
    const run = async () => {
      try {
        const blob = await decryptSpaceAttachment(channelId, att);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = entry.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        addToast(`${entry.name}: ${describeSpaceError(err)}`, 'error');
      }
    };
    const risky = namesForDangerCheck(entry.name, att.filename).find((n) =>
      isDangerousFile(n),
    );
    if (risky)
      useDangerousDownloadStore.getState().request(risky, () => void run());
    else void run();
  };
  const openInSpace = () => {
    if (isMobile) useNavigationStore.getState().openMobileOverlay('space');
    else openSpacePane(channelId, entry.parentId);
  };

  return (
    <div
      className={box}
      data-testid="space-ref-card"
      data-entry-name={entry.name}
    >
      <FileIcon
        size={28}
        className="shrink-0 text-text-subtle"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-text" title={entry.name}>
          {entry.name}
        </p>
        <p className="text-xs text-text-subtle">
          {formatSize(att.sizeBytes)} · in Space
        </p>
      </div>
      <button
        type="button"
        className="rounded p-1 text-text-subtle hover:bg-bg-elevated hover:text-text"
        onClick={openInSpace}
        aria-label={`Open ${entry.name} in Space`}
      >
        <FolderOpenIcon size={18} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="rounded p-1 text-text-subtle hover:bg-bg-elevated hover:text-text"
        onClick={download}
        aria-label={`Download ${entry.name}`}
      >
        <DownloadSimpleIcon size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
