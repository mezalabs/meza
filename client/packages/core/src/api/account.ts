import { Code, ConnectError, createClient } from '@connectrpc/connect';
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
 * The server checks the password and owned servers first, deleting nothing.
 * Then this asks each remote server the user joined from this device to
 * remove them, for at most LOGOUT_NOTIFY_TIMEOUT_MS, while the account can
 * still vouch for this device: an expired remote token is renewed with an
 * assertion from this server, which a deleted account can't get. Only then
 * is the account deleted. Leaving is best effort and covers only the remote
 * servers this device knows of, as no server keeps that list; should the
 * deletion then fail, the user has left them anyway. A server without the
 * check deletes first and the leaving follows, as before it. Last, this
 * unsubscribes from push and clears everything held locally, as logout does.
 */
export async function deleteAccount(password: string): Promise<void> {
  await withPasswordKey(password, async (authKey) => {
    let checked = true;
    try {
      await authClient.checkAccountDeletion({ authKey });
    } catch (err) {
      if (!(err instanceof ConnectError && err.code === Code.Unimplemented))
        throw err;
      checked = false;
    }
    if (checked) await leaveRemoteServers();
    await authClient.deleteAccount({ authKey });
    if (!checked) await leaveRemoteServers();
  });
  await unsubscribePush(LOGOUT_NOTIFY_TIMEOUT_MS);
  const { owner, clearAuth } = useAuthStore.getState();
  if (owner) await clearAuth(owner);
}

/** Asks each remote server this device knows of to remove the user. */
function leaveRemoteServers(): Promise<void> {
  return withTimeout(
    Promise.all(
      Object.entries(useFederationStore.getState().serverIndex).map(
        ([serverId, instanceUrl]) => federationLeave(instanceUrl, serverId),
      ),
    ),
    LOGOUT_NOTIFY_TIMEOUT_MS,
  );
}

/** Waits for work, but for at most ms; work's outcome is ignored. */
async function withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
