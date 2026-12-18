import {
  type Invite,
  listInvites,
  revokeInvite,
  useAuthStore,
  useServerStore,
} from '@meza/core';
import { useCallback, useEffect, useState } from 'react';
import { resolveDisplayName } from '../../hooks/useDisplayName.ts';
import {
  buttonStyles,
  ConfirmDialog,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import {
  inviteExpiry,
  inviteState,
  inviteUses,
  sortInvites,
} from './settingsLists.ts';

/** How many invites the server returns, newest first. */
const INVITE_LIST_LIMIT = 100;

export function InvitesSection({ serverId }: { serverId: string }) {
  const myId = useAuthStore((s) => s.user?.id);
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Invite | null>(null);
  const [showInactive, setShowInactive] = useState(false);

  const load = useCallback(() => {
    listInvites(serverId)
      .then((list) => {
        setInvites(list);
        setError(null);
      })
      .catch((err) =>
        setError(settingsErrorMessage(err, 'Couldn’t load invites.')),
      );
  }, [serverId]);

  useEffect(load, [load]);

  // The server lists only its newest invites, expired and revoked included,
  // so a full list may leave out older links that still work.
  const truncated = (invites?.length ?? 0) >= INVITE_LIST_LIMIT;
  const now = Date.now();
  const sorted = sortInvites(invites ?? [], now);
  const active = sorted.filter((i) => inviteState(i, now) === 'active');
  const inactive = sorted.filter((i) => inviteState(i, now) !== 'active');
  // The server lets only an invite's creator or the server owner revoke it.
  const canRevoke = (i: Invite) => i.creatorId === myId || ownerId === myId;

  const row = (inv: Invite) => {
    const state = inviteState(inv, now);
    return (
      <li key={inv.code} className="flex items-center gap-3 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <code
              className={`font-mono text-sm ${state === 'active' ? 'text-text' : 'text-text-subtle line-through'}`}
            >
              {inv.code}
            </code>
          </div>
          <div className="text-xs text-text-subtle">
            Created by {resolveDisplayName(inv.creatorId, serverId)} ·{' '}
            {inviteUses(inv)} · {inviteExpiry(inv, now)}
          </div>
        </div>
        {state === 'active' && canRevoke(inv) && (
          <button
            type="button"
            onClick={() => setRevoking(inv)}
            className={`${buttonStyles.dangerGhost} ${buttonStyles.small}`}
          >
            Revoke
          </button>
        )}
      </li>
    );
  };

  return (
    <SettingsPage
      title="Invites"
      wide
      description="Links that let people join this server. Revoke a link to stop new people joining with it; people who already joined stay. A link’s full address is only shown when it’s created, because it can carry the keys new members need to read encrypted channels."
    >
      {error && <p className="text-sm text-error">{error}</p>}
      {truncated && (
        <p className="text-sm text-warning">
          Only the {INVITE_LIST_LIMIT} newest links are listed. Older links that
          still work may not appear here.
        </p>
      )}
      {invites === null && !error ? (
        <p className="text-sm text-text-muted">Loading invites…</p>
      ) : active.length === 0 && truncated ? (
        <p className="text-sm text-text-muted">
          None of the newest links are active.
        </p>
      ) : active.length === 0 ? (
        <p className="text-sm text-text-muted">
          No active invite links. Create one with the “Invite people” button at
          the top of the channel list.
        </p>
      ) : (
        <ul className="divide-y divide-border/60 rounded-lg border border-border">
          {active.map(row)}
        </ul>
      )}

      {inactive.length > 0 && (
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => setShowInactive((v) => !v)}
            className="text-sm text-text-muted hover:text-text"
            aria-expanded={showInactive}
          >
            {showInactive ? 'Hide' : 'Show'} expired and revoked (
            {inactive.length})
          </button>
          {showInactive && (
            <ul className="divide-y divide-border/60 rounded-lg border border-border">
              {inactive.map(row)}
            </ul>
          )}
        </div>
      )}

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title="Revoke this invite link?"
        description={
          <p>
            Nobody new can join with{' '}
            <code className="font-mono text-text">{revoking?.code}</code>.
            People who already joined with it stay in the server.
          </p>
        }
        errorFallback="Couldn’t revoke the invite."
        confirmLabel="Revoke link"
        onConfirm={async () => {
          if (!revoking) return;
          await revokeInvite(revoking.code);
          load();
        }}
      />
    </SettingsPage>
  );
}
