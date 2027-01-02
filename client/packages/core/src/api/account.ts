import { createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import { unsubscribePush } from '../push/push-manager.ts';
import { useAuthStore } from '../store/auth.ts';
import { useFederationStore } from '../store/federation.ts';
import { LOGOUT_NOTIFY_TIMEOUT_MS } from './auth.ts';
import { withPasswordKey } from './chat.ts';
import { transport } from './client.ts';
import { federationLeave } from './federation.ts';

const authClient = createClient(AuthService, transport);

/**
 * Deletes the signed-in account, confirmed with the user's password, and
 * signs out here. The server refuses while the user owns a server; the
 * refusal is thrown as a message to show, as is a wrong password.
 *
 * Once the account is gone, this asks each remote server the user joined to
 * remove them (best effort: those sessions are theirs, not this instance's)
 * and unsubscribes from push, each for at most LOGOUT_NOTIFY_TIMEOUT_MS, then
 * clears everything held locally, as logout does.
 */
export async function deleteAccount(password: string): Promise<void> {
  await withPasswordKey(password, (authKey) =>
    authClient.deleteAccount({ authKey }),
  );
  const leaves = Object.entries(useFederationStore.getState().serverIndex).map(
    ([serverId, instanceUrl]) => federationLeave(instanceUrl, serverId),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.all([
    Promise.race([
      Promise.all(leaves),
      new Promise((resolve) => {
        timer = setTimeout(resolve, LOGOUT_NOTIFY_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer)),
    unsubscribePush(LOGOUT_NOTIFY_TIMEOUT_MS),
  ]);
  const { owner, clearAuth } = useAuthStore.getState();
  if (owner) await clearAuth(owner);
}
