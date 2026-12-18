import { LinkBreakIcon, LinkIcon } from '@phosphor-icons/react';
import { syncBannerCopy } from './permissionCopy.ts';
import { buttonStyles } from './SettingsPrimitives.tsx';

interface SyncStatusBannerProps {
  channelGroupId?: string;
  permissionsSynced?: boolean;
  categoryName?: string;
  onSync: () => void;
  isSyncing?: boolean;
  channelOverrideCount?: number;
}

export function SyncStatusBanner({
  channelGroupId,
  permissionsSynced,
  categoryName,
  onSync,
  isSyncing,
  channelOverrideCount,
}: SyncStatusBannerProps) {
  // No category assigned: nothing to show.
  if (!channelGroupId) return null;

  const copy = syncBannerCopy({
    synced: !!permissionsSynced,
    channelOverrideCount: channelOverrideCount ?? 0,
    categoryName: categoryName || 'its category',
  });
  const hasOwn = !permissionsSynced && (channelOverrideCount ?? 0) > 0;
  const Icon = hasOwn ? LinkBreakIcon : LinkIcon;

  return (
    <div
      className={`flex flex-wrap items-start justify-between gap-3 rounded-md border px-3.5 py-3 ${
        hasOwn
          ? 'border-warning/30 bg-warning/5'
          : 'border-border bg-bg-surface'
      }`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <Icon
          size={18}
          weight="bold"
          className={`mt-0.5 shrink-0 ${hasOwn ? 'text-warning' : 'text-text-muted'}`}
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="text-sm font-medium text-text">{copy.title}</p>
          <p className="mt-0.5 text-xs text-text-muted">{copy.body}</p>
        </div>
      </div>
      {copy.canMatch && (
        <button
          type="button"
          disabled={isSyncing}
          onClick={onSync}
          className={`${buttonStyles.secondary} ${buttonStyles.small}`}
        >
          {isSyncing ? 'Matching…' : 'Match category…'}
        </button>
      )}
    </div>
  );
}
