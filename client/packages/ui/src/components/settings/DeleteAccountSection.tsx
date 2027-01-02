import {
  deleteAccount,
  type Server,
  useAuthStore,
  useServerStore,
} from '@meza/core';
import { useShallow } from 'zustand/react/shallow';
import { useNavigationStore } from '../../stores/navigation.ts';
import { openServerSettingsPane } from '../../stores/tiling.ts';
import { DeleteByNameSection } from './DeleteByNameSection.tsx';
import { buttonStyles, SettingsPage } from './SettingsPrimitives.tsx';

/** The servers userId owns, by name. */
export function ownedServers(
  servers: Record<string, Server>,
  userId: string | undefined,
): Server[] {
  return Object.values(servers)
    .filter((s) => userId && s.ownerId === userId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Deletes the account, once the user owns no server. Until then it lists
 * the servers they own, each with a way to hand it over or delete it.
 */
export function DeleteAccountSection() {
  const user = useAuthStore((s) => s.user);
  const owned = useServerStore(
    useShallow((s) => ownedServers(s.servers, user?.id)),
  );
  if (!user) return null;
  return <DeleteAccountPage username={user.username} owned={owned} />;
}

export function DeleteAccountPage({
  username,
  owned,
}: {
  username: string;
  owned: Server[];
}) {
  if (owned.length > 0) {
    return (
      <SettingsPage
        title="Delete Account"
        description={`You own ${owned.length === 1 ? 'a server' : `${owned.length} servers`}. Before you can delete your account, transfer each one to another member or delete it.`}
      >
        <ul className="divide-y divide-border/60 rounded-lg border border-border">
          {owned.map((server) => (
            <li
              key={server.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <span className="min-w-0 truncate text-sm font-medium text-text">
                {server.name}
              </span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`${buttonStyles.secondary} ${buttonStyles.small}`}
                  onClick={() => openOwnedServer(server.id, 'transfer')}
                >
                  Transfer ownership
                </button>
                <button
                  type="button"
                  className={`${buttonStyles.dangerGhost} ${buttonStyles.small}`}
                  onClick={() => openOwnedServer(server.id, 'delete')}
                >
                  Delete server
                </button>
              </div>
            </li>
          ))}
        </ul>
      </SettingsPage>
    );
  }

  return (
    <DeleteByNameSection
      title="Delete Account"
      description={
        <>
          Deletes your account for good and signs you out everywhere. You leave
          every server, and your profile, friends, personal emoji and sounds are
          deleted. Messages you sent stay where they are, shown as from{' '}
          <strong>Deleted User</strong>, as do emoji and sounds you added to
          servers. This can’t be undone.
        </>
      }
      name={username}
      inputId="delete-account-username"
      buttonLabel="Delete account"
      requirePassword
      onDelete={deleteAccount}
      errorFallback="Couldn’t delete your account."
    />
  );
}

/** Server settings on that page, in place of these settings. */
function openOwnedServer(serverId: string, section: 'transfer' | 'delete') {
  useNavigationStore.getState().closeMobileOverlay();
  openServerSettingsPane(serverId, section);
}
