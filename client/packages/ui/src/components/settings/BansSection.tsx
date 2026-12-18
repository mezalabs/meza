import { listBans, unbanMember, useAuthStore } from '@meza/core';
import { useEffect, useState } from 'react';
import { resolveDisplayName } from '../../hooks/useDisplayName.ts';
import { Avatar } from '../shared/Avatar.tsx';
import {
  buttonStyles,
  Callout,
  ConfirmDialog,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

type Ban = Awaited<ReturnType<typeof listBans>>[number];

interface BansSectionProps {
  serverId: string;
}

export function BansSection({ serverId }: BansSectionProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const [bans, setBans] = useState<Ban[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unbanTarget, setUnbanTarget] = useState<Ban | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey retries the load.
  useEffect(() => {
    if (!isAuthenticated || !serverId) return;
    let cancelled = false;
    setIsLoading(true);
    setLoadError(null);
    listBans(serverId)
      .then((result) => {
        if (!cancelled) setBans(result);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(settingsErrorMessage(err, 'Couldn’t load bans.'));
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [serverId, isAuthenticated, reloadKey]);

  const targetName = unbanTarget
    ? resolveDisplayName(unbanTarget.userId, serverId)
    : '';

  return (
    <SettingsPage
      title="Bans"
      description="People who can’t rejoin this server. Unbanning lets them join again with an invite; it doesn’t add them back."
      wide
    >
      {isLoading ? (
        <p className="text-sm text-text-muted">Loading bans…</p>
      ) : loadError ? (
        <Callout
          tone="danger"
          title="Bans couldn’t be loaded"
          action={
            <button
              type="button"
              className={`${buttonStyles.secondary} ${buttonStyles.small}`}
              onClick={() => setReloadKey((k) => k + 1)}
            >
              Try again
            </button>
          }
        >
          {loadError}
        </Callout>
      ) : bans.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-text-muted">
          Nobody is banned. People you ban from the member list show up here.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {bans.map((ban) => {
            const name = resolveDisplayName(ban.userId, serverId);
            const date = ban.createdAt
              ? new Date(Number(ban.createdAt.seconds) * 1000)
              : null;
            return (
              <li
                key={ban.userId}
                className="flex items-center justify-between gap-3 rounded-lg border border-border bg-bg-surface p-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <Avatar displayName={name} size="lg" />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-sm font-medium text-text">
                      {name}
                    </span>
                    {ban.reason && (
                      <span className="text-xs text-text-muted">
                        Reason: {ban.reason}
                      </span>
                    )}
                    {date && (
                      <span className="text-xs text-text-subtle">
                        Banned {date.toLocaleDateString()}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setUnbanTarget(ban)}
                  className={`${buttonStyles.secondary} ${buttonStyles.small}`}
                >
                  Unban
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={unbanTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUnbanTarget(null);
        }}
        title={`Unban ${targetName}?`}
        description={`${targetName} will be able to join again with an invite.`}
        errorFallback="Couldn’t unban. Try again."
        confirmLabel="Unban"
        tone="primary"
        onConfirm={async () => {
          if (!unbanTarget) return;
          const { userId } = unbanTarget;
          await unbanMember(serverId, userId);
          setBans((prev) => prev.filter((b) => b.userId !== userId));
        }}
      />
    </SettingsPage>
  );
}
