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
  HardDrivesIcon,
  LinkBreakIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useMobile } from '../../hooks/useMobile.ts';
import { useDangerousDownloadStore } from '../../stores/dangerousDownload.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import { openSpacePane } from '../../stores/tiling.ts';
import { isDangerousFile } from '../../utils/dangerousFiles.ts';
import { fileVisual, formatSize } from './fileVisuals.tsx';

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
    'group/card flex max-w-sm items-center gap-3 rounded-lg border border-border bg-bg-surface p-2 pr-2.5 transition-colors hover:border-accent/30';
  const glyphBox =
    'flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-bg-base ring-1 ring-border';
  const action =
    'flex h-7 w-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-accent/[0.12] hover:text-accent';

  if (entry === undefined) {
    return (
      <div className={box} aria-busy="true">
        <span className={`${glyphBox} animate-pulse`}>
          <FileIcon size={22} className="text-text-subtle" aria-hidden="true" />
        </span>
        <span className="truncate text-sm text-text-muted">
          {ref_.n || 'File'}
        </span>
      </div>
    );
  }
  if (entry === null || !entry.attachment) {
    return (
      <div className={box} data-testid="space-ref-unavailable">
        <span className={glyphBox}>
          <LinkBreakIcon
            size={22}
            className="text-text-subtle"
            aria-hidden="true"
          />
        </span>
        <span className="text-sm text-text-muted">
          File no longer available
        </span>
      </div>
    );
  }

  const att = entry.attachment;
  const visual = fileVisual(att.contentType, att.filename || entry.name);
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
      <span className={glyphBox}>
        <visual.Icon
          size={22}
          weight="duotone"
          className={visual.tone}
          aria-hidden="true"
        />
      </span>
      <div className="min-w-0 flex-1">
        <p
          className="truncate text-sm font-medium text-text"
          title={entry.name}
        >
          {entry.name}
        </p>
        <p className="flex items-center gap-1 text-xs text-text-subtle">
          {formatSize(att.sizeBytes)}
          <span aria-hidden="true">·</span>
          <HardDrivesIcon
            size={12}
            className="text-accent-muted"
            aria-hidden="true"
          />
          in Space
        </p>
      </div>
      <button
        type="button"
        className={action}
        onClick={openInSpace}
        title="Open in Space"
        aria-label={`Open ${entry.name} in Space`}
      >
        <FolderOpenIcon size={18} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={action}
        onClick={download}
        title="Download"
        aria-label={`Download ${entry.name}`}
      >
        <DownloadSimpleIcon size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
