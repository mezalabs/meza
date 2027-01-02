import {
  type Member,
  searchMembers,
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
import { type MemberIdentity, memberIdentity } from './settingsLists.ts';

/** How many matches the picker shows; more typing narrows them. */
const RESULT_LIMIT = 25;
/** How long typing pauses before the server is asked. */
const SEARCH_DELAY_MS = 250;

/**
 * Owner only: hand the server to another member, found by a server-side
 * search. They must have an account here, so members from other instances
 * aren't offered.
 */
export function TransferOwnershipSection({ serverId }: { serverId: string }) {
  const name = useServerStore((s) => s.servers[serverId]?.name ?? '');
  // The server searches, so a big server isn't loaded page by page. The
  // last answer, with what it answered.
  const [result, setResult] = useState<{
    query: string;
    members: Member[];
  } | null>(null);
  const profiles = useUsersStore((s) => s.profiles);
  const myId = useAuthStore((s) => s.user?.id);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<MemberIdentity | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const trimmed = query.trim();
  useEffect(() => {
    // Cancels a search still running once the query moves on.
    const abort = new AbortController();
    const timer = setTimeout(
      () =>
        searchMembers(serverId, trimmed, {
          limit: RESULT_LIMIT,
          localOnly: true,
          signal: abort.signal,
        }).then(
          (found) => {
            if (abort.signal.aborted) return;
            setResult({ query: trimmed, members: found });
            setError(null);
          },
          (err) => {
            if (abort.signal.aborted) return;
            setResult(null);
            setError(settingsErrorMessage(err, 'Couldn’t load members.'));
          },
        ),
      trimmed ? SEARCH_DELAY_MS : 0,
    );
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [serverId, trimmed]);

  // An answer to an earlier query shows dimmed, without its buttons, until
  // this one's comes.
  const members = result?.members ?? null;
  const stale = result?.query !== trimmed;
  // In the server's order: best matches first.
  const candidates = useMemo(
    () =>
      (members ?? [])
        .filter((m) => m.userId !== myId)
        .map((m) => memberIdentity(m, profiles[m.userId])),
    [members, profiles, myId],
  );
  const more = members?.length === RESULT_LIMIT;

  let emptyText = 'No one else here can own the server yet.';
  if (members === null) emptyText = 'Loading members…';
  else if (stale) emptyText = 'Searching…';
  else if (trimmed) emptyText = 'No members match your search.';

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
        <ul
          aria-busy={stale}
          className={`max-w-md divide-y divide-border/60 rounded-lg border border-border ${stale ? 'opacity-60' : ''}`}
        >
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
                disabled={stale}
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
      {more && (
        <p className="text-xs text-text-subtle">
          {trimmed
            ? `The first ${RESULT_LIMIT} matches. Type more to narrow them.`
            : `The first ${RESULT_LIMIT} members. Type a name to find someone else.`}
        </p>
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
