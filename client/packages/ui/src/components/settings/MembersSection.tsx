import {
  listMembers,
  listRoles,
  useAuthStore,
  useMemberStore,
  useRoleStore,
  useServerStore,
  useUsersStore,
} from '@meza/core';
import { CrownSimpleIcon, DotsThreeIcon } from '@phosphor-icons/react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { roleColorHex } from '../../utils/color.ts';
import { MemberContextMenu } from '../chat/MemberContextMenu.tsx';
import { Avatar } from '../shared/Avatar.tsx';
import { SettingsPage } from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import { matchesMember } from './settingsLists.ts';

const EMPTY: never[] = [];

export function MembersSection({ serverId }: { serverId: string }) {
  const members = useMemberStore((s) => s.byServer[serverId] ?? EMPTY);
  const roles = useRoleStore((s) => s.byServer[serverId] ?? EMPTY);
  const profiles = useUsersStore((s) => s.profiles);
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);
  const myId = useAuthStore((s) => s.user?.id);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listMembers(serverId).catch((err) =>
      setError(settingsErrorMessage(err, 'Couldn’t load members.')),
    );
    listRoles(serverId).catch(() => {});
  }, [serverId]);

  const roleById = useMemo(() => new Map(roles.map((r) => [r.id, r])), [roles]);

  // Built once per data change; typing in the search box only filters.
  const allRows = useMemo(() => {
    return members
      .map((m) => {
        const profile = profiles[m.userId];
        const displayName =
          m.nickname || profile?.displayName || profile?.username || 'Unknown';
        const memberRoles = m.roleIds
          .filter((id) => id !== serverId)
          .map((id) => roleById.get(id))
          .filter((r) => r !== undefined)
          .sort((a, b) => b.position - a.position);
        return {
          userId: m.userId,
          displayName,
          username: profile?.username ?? '',
          avatarUrl: profile?.avatarUrl,
          roles: memberRoles,
        };
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [members, profiles, roleById, serverId]);
  const rows = useMemo(
    () => allRows.filter((r) => matchesMember(r, query)),
    [allRows, query],
  );

  return (
    <SettingsPage
      title="Members"
      wide
      description="Change someone’s roles, or remove them from the server. Right-click a member, or use the ⋯ button."
    >
      <div className="flex items-center gap-3">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search members"
          aria-label="Search members"
          className="w-full max-w-xs rounded-md border border-border bg-bg-surface px-3 py-1.5 text-sm text-text placeholder:text-text-subtle focus:border-accent focus:outline-none"
        />
        <span className="text-xs text-text-subtle">
          {members.length} {members.length === 1 ? 'member' : 'members'}
        </span>
      </div>

      {error && <p className="text-sm text-error">{error}</p>}

      {rows.length === 0 && !error ? (
        <p className="text-sm text-text-muted">
          {query ? 'No members match your search.' : 'Loading members…'}
        </p>
      ) : (
        <ul className="divide-y divide-border/60 rounded-lg border border-border">
          {rows.map((r) => (
            <MemberRow
              key={r.userId}
              serverId={serverId}
              row={r}
              isOwner={r.userId === ownerId}
              isSelf={r.userId === myId}
            />
          ))}
        </ul>
      )}
    </SettingsPage>
  );
}

const MemberRow = memo(function MemberRow({
  serverId,
  row,
  isOwner,
  isSelf,
}: {
  serverId: string;
  row: {
    userId: string;
    displayName: string;
    username: string;
    avatarUrl?: string;
    roles: { id: string; name: string; color: number }[];
  };
  isOwner: boolean;
  isSelf: boolean;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  // The ⋯ button opens the same menu as a right-click on the row.
  function openMenu(e: React.MouseEvent<HTMLButtonElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    rowRef.current?.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left,
        clientY: rect.bottom + 4,
      }),
    );
  }

  return (
    <li>
      <MemberContextMenu
        serverId={serverId}
        userId={row.userId}
        displayName={row.displayName}
      >
        <div
          ref={rowRef}
          className="flex items-center gap-3 px-3 py-2.5 hover:bg-bg-surface/60"
        >
          <Avatar
            avatarUrl={row.avatarUrl}
            displayName={row.displayName}
            size="md"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-medium text-text">
                {row.displayName}
              </span>
              {isOwner && (
                <span
                  className="flex items-center gap-0.5 text-xs text-warning"
                  title="Server owner"
                >
                  <CrownSimpleIcon size={12} weight="fill" aria-hidden="true" />
                  Owner
                </span>
              )}
              {isSelf && (
                <span className="text-xs text-text-subtle">(you)</span>
              )}
            </div>
            {row.username && (
              <div className="truncate text-xs text-text-subtle">
                @{row.username}
              </div>
            )}
          </div>
          <div className="hidden min-w-0 flex-wrap justify-end gap-1 sm:flex">
            {row.roles.slice(0, 3).map((role) => (
              <span
                key={role.id}
                className="flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs text-text-muted"
              >
                <span
                  className="size-2 rounded-full"
                  style={{
                    backgroundColor: roleColorHex(role.color) ?? 'currentColor',
                  }}
                  aria-hidden="true"
                />
                {role.name}
              </span>
            ))}
            {row.roles.length > 3 && (
              <span className="px-1 text-xs text-text-subtle">
                +{row.roles.length - 3}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={openMenu}
            className="shrink-0 rounded p-1.5 text-text-muted hover:bg-bg-elevated hover:text-text"
            aria-label={`Manage ${row.displayName}`}
          >
            <DotsThreeIcon size={18} weight="bold" aria-hidden="true" />
          </button>
        </div>
      </MemberContextMenu>
    </li>
  );
});
