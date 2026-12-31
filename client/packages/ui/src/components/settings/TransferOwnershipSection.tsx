import {
  listEveryMember,
  type Member,
  transferServerOwnership,
  useAuthStore,
  useServerStore,
  useUsersStore,
} from '@meza/core';
import { useEffect, useMemo, useState } from 'react';
import { Avatar } from '../shared/Avatar.tsx';
import { PasswordField } from './PasswordField.tsx';
import {
  buttonStyles,
  ConfirmDialog,
  inputClass,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import {
  type MemberIdentity,
  matchesMember,
  memberIdentity,
} from './settingsLists.ts';

/**
 * Owner only: hand the server to another member. They must have an account
 * here, so members from other instances aren't offered.
 */
export function TransferOwnershipSection({ serverId }: { serverId: string }) {
  const name = useServerStore((s) => s.servers[serverId]?.name ?? '');
  // All of them, not the first page the member store holds: anyone may be
  // the one the owner is looking for.
  const [members, setMembers] = useState<Member[] | null>(null);
  const profiles = useUsersStore((s) => s.profiles);
  const myId = useAuthStore((s) => s.user?.id);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<MemberIdentity | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    listEveryMember(serverId).then(
      (all) => current && setMembers(all),
      (err) =>
        current &&
        setError(settingsErrorMessage(err, 'Couldn’t load members.')),
    );
    return () => {
      current = false;
    };
  }, [serverId]);

  // Built once per data change; typing in the search box only filters.
  const allCandidates = useMemo(
    () =>
      (members ?? [])
        .filter((m) => m.userId !== myId && !m.homeUserId)
        .map((m) => memberIdentity(m, profiles[m.userId]))
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [members, profiles, myId],
  );
  const candidates = useMemo(
    () => allCandidates.filter((c) => matchesMember(c, query)),
    [allCandidates, query],
  );

  let emptyText = 'No one else here can own the server yet.';
  if (members === null) emptyText = 'Loading members…';
  else if (query) emptyText = 'No members match your search.';

  return (
    <SettingsPage
      title="Transfer Ownership"
      description={`Make another member the owner of ${name}. They get every permission, including deleting the server, and you become an ordinary member, free to leave.`}
    >
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search members"
        aria-label="Search members"
        className={`${inputClass} max-w-xs`}
      />
      {error && <p className="text-sm text-error">{error}</p>}
      {candidates.length === 0 && !error ? (
        <p className="text-sm text-text-muted">{emptyText}</p>
      ) : (
        <ul className="max-w-md divide-y divide-border/60 rounded-lg border border-border">
          {candidates.map((c) => (
            <li key={c.userId} className="flex items-center gap-3 px-3 py-2.5">
              <Avatar
                avatarUrl={c.avatarUrl}
                displayName={c.displayName}
                size="md"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-text">
                  {c.displayName}
                </div>
                {c.username && (
                  <div className="truncate text-xs text-text-subtle">
                    @{c.username}
                  </div>
                )}
              </div>
              <button
                type="button"
                className={`${buttonStyles.secondary} ${buttonStyles.small}`}
                onClick={() => {
                  setPassword('');
                  setChosen(c);
                }}
                aria-label={`Transfer to ${c.displayName}`}
              >
                Transfer
              </button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={chosen !== null}
        onOpenChange={(open) => {
          if (!open) setChosen(null);
        }}
        title={`Transfer ${name} to ${chosen?.displayName}?`}
        description={
          <p>
            {chosen?.displayName} becomes the owner at once. You can’t take the
            server back unless they transfer it to you.
          </p>
        }
        confirmLabel="Transfer ownership"
        confirmDisabled={!password}
        errorFallback="Couldn’t transfer ownership."
        onConfirm={async () => {
          if (chosen) {
            await transferServerOwnership(serverId, chosen.userId, password);
          }
        }}
      >
        <PasswordField
          id="transfer-ownership-password"
          value={password}
          onChange={setPassword}
        />
      </ConfirmDialog>
    </SettingsPage>
  );
}
