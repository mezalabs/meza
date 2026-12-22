import { createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import { transport } from '../api/client.ts';
import { isSessionReady, onSessionReady } from '../crypto/session.ts';
import { useAuthStore } from '../store/auth.ts';
import type { PushAdapter, PushSubscriptionDetails } from './types.ts';

const authClient = createClient(AuthService, transport);

async function registerDevice(
  platform: string,
  details: PushSubscriptionDetails | null,
): Promise<void> {
  await authClient.registerDevice({
    devicePublicKey: new Uint8Array(0),
    deviceSignature: new Uint8Array(0),
    deviceName: '',
    platform,
    pushEndpoint: details?.pushEndpoint ?? '',
    pushP256dh: details?.pushP256dh ?? '',
    pushAuth: details?.pushAuth ?? '',
    pushToken: details?.pushToken ?? '',
  });
}

type AuthView = { isAuthenticated: boolean; owner: string | null };

/** The adapter startPushRegistration was given, for unsubscribePush. */
let activeAdapter: PushAdapter | null = null;

/**
 * Drop this install's push subscription when the user signs out.
 * Best-effort: errors are logged and a push service that doesn't answer
 * within timeoutMs is left behind. Only web push really unsubscribes (the
 * Capacitor and Electron adapters keep their token); the server deletes the
 * signed-out device either way, which is what stops the pushes.
 */
export async function unsubscribePush(timeoutMs: number): Promise<void> {
  if (!activeAdapter) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      activeAdapter.unsubscribe(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch (err) {
    console.warn('Push unsubscribe failed:', err);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Register this device for push once per sign-in, but only after the
 * encrypted session is ready. Registering on the auth commit alone could
 * enable push for a tab that bootstrap then signs out, or, after a slow
 * permission prompt, for whichever account signed in meanwhile.
 * Returns a function that stops watching for sign-ins.
 */
export function startPushRegistration(adapter: PushAdapter): () => void {
  activeAdapter = adapter;
  const stillCurrent = (owner: string) => {
    const { isAuthenticated, owner: current } = useAuthStore.getState();
    return isAuthenticated && current === owner && isSessionReady();
  };

  const onAuth = (state: AuthView, prev: AuthView) => {
    const owner = state.owner;
    if (!state.isAuthenticated || prev.isAuthenticated || !owner) return;
    // teardownSession drops this callback, so a closed session never registers.
    onSessionReady(() => {
      if (!stillCurrent(owner)) return;
      adapter
        .subscribe()
        .then((details) =>
          // A permission prompt can outlast the sign-in that opened it.
          stillCurrent(owner)
            ? registerDevice(adapter.platform, details)
            : undefined,
        )
        .catch((err) => console.error('Push subscription failed:', err));
    });
  };

  onAuth(useAuthStore.getState(), { isAuthenticated: false, owner: null });
  return useAuthStore.subscribe(onAuth);
}
