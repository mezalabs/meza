import {
  type AuditLogEntry,
  listAuditLog,
  listRoles,
  useAuthStore,
  useChannelGroupStore,
  useChannelStore,
  useMemberStore,
  useRoleStore,
  useServerStore,
  useUsersStore,
} from '@meza/core';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  fetchMissingProfile,
  findDisplayName,
  resolveDisplayName,
} from '../../hooks/useDisplayName.ts';
import {
  AUDIT_ACTION_LABELS,
  type AuditNames,
  describeAuditEntry,
} from './auditLog.ts';
import {
  buttonStyles,
  Callout,
  inputClass,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

const PAGE_SIZE = 50;

interface AuditLogSectionProps {
  serverId: string;
}

export function AuditLogSection({ serverId }: AuditLogSectionProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState('');
  const [actorId, setActorId] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const actionId = useId();
  const actorSelectId = useId();
  // Bumped by each first-page load and on cleanup: a response for an older
  // generation (another filter, or after unmount) is dropped.
  const generation = useRef(0);

  // The first page, again whenever a filter changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey retries the load.
  useEffect(() => {
    if (!isAuthenticated || !serverId) return;
    const asked = ++generation.current;
    const current = () => asked === generation.current;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    listAuditLog({ serverId, action, actorId, limit: PAGE_SIZE })
      .then((page) => {
        if (!current()) return;
        setEntries(page.entries);
        setHasMore(page.hasMore);
      })
      .catch((err) => {
        if (!current()) return;
        setEntries([]);
        setError(settingsErrorMessage(err, 'Couldn’t load the audit log.'));
      })
      .finally(() => {
        if (current()) setLoading(false);
      });
    return () => {
      generation.current++;
    };
  }, [serverId, isAuthenticated, action, actorId, reloadKey]);

  const loadMore = async () => {
    const last = entries[entries.length - 1];
    if (!last) return;
    const asked = generation.current;
    const current = () => asked === generation.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await listAuditLog({
        serverId,
        action,
        actorId,
        cursor: last.id,
        limit: PAGE_SIZE,
      });
      if (!current()) return;
      setEntries((prev) => [...prev, ...page.entries]);
      setHasMore(page.hasMore);
    } catch (err) {
      if (current()) {
        setError(settingsErrorMessage(err, 'Couldn’t load more entries.'));
      }
    } finally {
      if (current()) setLoadingMore(false);
    }
  };

  // Role names come from the roles list; load it if nothing has.
  useEffect(() => {
    listRoles(serverId, { maxAgeMs: 60_000 }).catch(() => {});
  }, [serverId]);

  // Fetch the profiles of moderators and members no store knows, such as
  // someone banned: their arrival re-renders the names.
  useEffect(() => {
    for (const e of entries) {
      for (const id of [e.actorId, e.targetType === 'user' ? e.targetId : '']) {
        if (id && !findDisplayName(id, serverId)) fetchMissingProfile(id);
      }
    }
  }, [entries, serverId]);

  // Subscribed so names follow the stores.
  const roles = useRoleStore((s) => s.byServer[serverId]);
  const channels = useChannelStore((s) => s.byServer[serverId]);
  const groups = useChannelGroupStore((s) => s.byServer[serverId]);
  const members = useMemberStore((s) => s.byServer[serverId]);
  const profiles = useUsersStore((s) => s.profiles);
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);

  // biome-ignore lint/correctness/useExhaustiveDependencies: members and profiles feed resolveDisplayName through the stores.
  const names = useMemo<AuditNames>(() => {
    const byId = (items?: { id: string; name: string }[]) =>
      new Map((items ?? []).map((i) => [i.id, i.name]));
    const roleNames = byId(roles);
    const channelNames = byId(channels);
    const groupNames = byId(groups);
    return {
      serverId,
      user: (id) => resolveDisplayName(id, serverId),
      role: (id) => roleNames.get(id),
      channel: (id) => channelNames.get(id),
      category: (id) => groupNames.get(id),
    };
  }, [serverId, roles, channels, groups, members, profiles]);

  const described = useMemo(
    () => entries.map((e) => ({ e, ...describeAuditEntry(e, names) })),
    [entries, names],
  );

  // Members holding a role besides @everyone: likely moderators.
  const roleHolders = useMemo(
    () =>
      (members ?? [])
        .filter((m) => m.roleIds.some((r) => r !== serverId))
        .map((m) => m.userId),
    [members, serverId],
  );

  // Moderators to filter by: the owner, role holders, and anyone the loaded
  // entries name as a moderator.
  const moderators = useMemo(() => {
    const ids = new Set<string>(roleHolders);
    if (ownerId) ids.add(ownerId);
    for (const e of entries) if (e.actorId) ids.add(e.actorId);
    if (actorId) ids.add(actorId);
    return [...ids]
      .map((id) => ({ id, name: names.user(id) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [ownerId, roleHolders, entries, actorId, names]);

  const filtered = action !== '' || actorId !== '';

  return (
    <SettingsPage
      title="Audit Log"
      description="What admins and moderators changed in this server, newest first. Entries are kept for 90 days and never include message content."
      wide
    >
      <div className="space-y-4">
        <div className="flex flex-wrap gap-3">
          <div className="min-w-[10rem] flex-1 space-y-1.5">
            <label htmlFor={actionId} className="block text-sm text-text">
              Action
            </label>
            <select
              id={actionId}
              className={inputClass}
              value={action}
              onChange={(e) => setAction(e.target.value)}
            >
              <option value="">All actions</option>
              {Object.entries(AUDIT_ACTION_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-[10rem] flex-1 space-y-1.5">
            <label htmlFor={actorSelectId} className="block text-sm text-text">
              Moderator
            </label>
            <select
              id={actorSelectId}
              className={inputClass}
              value={actorId}
              onChange={(e) => setActorId(e.target.value)}
            >
              <option value="">Everyone</option>
              {moderators.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <Callout
            tone="danger"
            title="The audit log couldn’t be loaded"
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
            {error}
          </Callout>
        )}

        {loading ? (
          <p className="text-sm text-text-muted">Loading the audit log…</p>
        ) : entries.length === 0 && !error ? (
          <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-text-muted">
            {filtered
              ? 'No entries match these filters.'
              : 'Nothing yet. Bans, role changes and other moderation show up here.'}
          </p>
        ) : (
          <ul className="flex flex-col gap-2" aria-label="Audit log entries">
            {described.map(({ e, summary, details }) => {
              const when = e.createdAt
                ? new Date(Number(e.createdAt.seconds) * 1000)
                : null;
              return (
                <li
                  key={e.id}
                  className="rounded-lg border border-border bg-bg-surface p-3"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <span className="min-w-0 break-words text-sm font-medium text-text">
                      {summary}
                    </span>
                    {when && (
                      <time
                        dateTime={when.toISOString()}
                        className="shrink-0 text-xs text-text-subtle"
                      >
                        {when.toLocaleString()}
                      </time>
                    )}
                  </div>
                  {details.length > 0 && (
                    <ul className="mt-1 space-y-0.5">
                      {details.map((d) => (
                        <li
                          key={d}
                          className="break-words text-xs text-text-muted"
                        >
                          {d}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {hasMore && !loading && (
          <button
            type="button"
            className={buttonStyles.secondary}
            onClick={loadMore}
            disabled={loadingMore}
          >
            {loadingMore ? 'Loading…' : 'Load more'}
          </button>
        )}
      </div>
    </SettingsPage>
  );
}
