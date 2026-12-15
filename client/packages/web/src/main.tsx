import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './index.css';

import {
  applyDeepLinkInvite,
  bootstrapSession,
  clearPendingPushNav,
  consumePendingPushNav,
  currentAuth,
  detachAuth,
  ElectronBadgeAdapter,
  gatewayConnect,
  initEmojiCachePersistence,
  isCapacitor,
  isClosedBoundary,
  isElectron,
  isSessionReady,
  onCrossTabTeardown,
  onSessionReady,
  parseDeepLink,
  prefetchMediaToken,
  startBadgeSync,
  startPushRegistration,
  stopBadgeSync,
  teardownSession,
  useAuthStore,
  useInviteStore,
  useMediaTokenStore,
} from '@meza/core';
import {
  DeepLinkInviteOverlay,
  InviteLanding,
  initUpdateListeners,
  LandingPage,
  resetE2EEKeyProvider,
  Shell,
  TitleBar,
  useNavigationStore,
  useTilingStore,
} from '@meza/ui';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { navigateFromPush } from './navigate.ts';
import { clearAllDeliveredNotifications } from './notifications-cleanup.ts';
import { parsePushDeepLink } from './push-deeplink.ts';

// One-time migration: clear stale anonymous sessions from localStorage.
// Previous versions stored anonymous user sessions that are no longer valid.
const storedAuth = localStorage.getItem('meza-auth');
if (storedAuth) {
  try {
    const parsed = JSON.parse(storedAuth);
    if (parsed?.state?.user?.isAnonymous) {
      localStorage.removeItem('meza-auth');
    }
  } catch {
    // Ignore parse errors — localStorage may be corrupted.
  }
}

// Parse /invite/{code} from the current URL and store it before React renders.
const inviteMatch = window.location.pathname.match(
  /^\/invite\/([a-z0-9]{8})$/i,
);
if (inviteMatch) {
  useInviteStore.getState().setPendingCode(inviteMatch[1]?.toLowerCase() ?? '');
  // Capture fragment (invite secret for E2EE key bundle) — never sent to server
  const fragment = window.location.hash.slice(1); // strip '#'
  if (fragment) {
    useInviteStore.getState().setInviteSecret(fragment);
  }
  history.replaceState(null, '', '/');
}

// Consume cold-window push-navigation params written by sw-push.js when no
// Meza window was open at notification-click time. Format: /?channel_id=…
// &kind=…&user_id=…  Scrub the URL immediately so the params do not bleed
// into the address bar or future history reads, then hand the intent to
// navigateFromPush — it will buffer when the session is not yet ready and
// the App's drain effect replays it once `sessionReady && isAuthenticated`.
const pushNavParams = new URLSearchParams(window.location.search);
const pushNavChannelId = pushNavParams.get('channel_id');
if (pushNavChannelId) {
  const intent = {
    kind: pushNavParams.get('kind') ?? undefined,
    channel_id: pushNavChannelId,
    user_id: pushNavParams.get('user_id') ?? undefined,
  };
  history.replaceState(null, '', '/');
  navigateFromPush(intent);
}

// Register deep link handler for Electron — before React render so it's ready
// when the main process sends the buffered cold-start deep link on did-finish-load.
//
// HMR caveat: this listener has no unsubscribe API, so dev-mode hot reloads
// can register additional copies. In production (no HMR) it is registered
// exactly once at module load.
if (window.electronAPI?.deepLink) {
  window.electronAPI.deepLink.onNavigate((url: string) => {
    // Handle invite deep links: meza://i/{host}/{code}?s={secret}
    const invite = parseDeepLink(url);
    if (invite) {
      applyDeepLinkInvite(invite);
      return;
    }

    // Handle channel/DM deep links from notification taps. URL format is
    // documented in push-deeplink.ts (the canonical spec). Translate the
    // parsed `kind: "channel"` to the navigation `"message"` value used by
    // navigateFromPush — same routing in either case.
    const link = parsePushDeepLink(url);
    if (link) {
      navigateFromPush({
        kind: link.kind === 'dm' ? 'dm' : 'message',
        channel_id: link.channelId,
        user_id: link.userId,
      });
    }
  });
}

// Only a validated, still-attached owner may finish an asynchronous bootstrap.
async function connectOwner(owner: string) {
  try {
    if (!(await bootstrapSession())) throw new Error('Missing tab key');
    await gatewayConnect({ owner });
  } catch {
    detachAuth(owner, 'Sign in to restore this tab.');
  }
}
const initialAuth = useAuthStore.getState();
if (initialAuth.isAuthenticated && initialAuth.owner)
  void connectOwner(initialAuth.owner);

useAuthStore.subscribe((state, prevState) => {
  if (
    state.isAuthenticated &&
    state.accessToken &&
    !prevState.isAuthenticated
  ) {
    if (state.owner) void connectOwner(state.owner);
    // On login, clear any tray notifications left over from a prior session
    // on this device. Defensive — the symmetric cleanup on logout below
    // already covers the common case, but logout can be killed mid-flight
    // (browser tab close, force quit on mobile).
    const owner = state.owner;
    if (owner)
      void clearAllDeliveredNotifications(
        async () => !!(await currentAuth(owner)),
      );
  } else if (
    prevState.closing &&
    !state.closing &&
    !state.isAuthenticated &&
    state.owner &&
    state.owner !== prevState.owner
  ) {
    const tombstone = state.owner;
    void clearAllDeliveredNotifications(() => isClosedBoundary(tombstone));
  } else if (!state.isAuthenticated && prevState.isAuthenticated) {
    void teardownSession(false);
    resetE2EEKeyProvider();
    useNavigationStore.getState().reset();
    useTilingStore.getState().resetLayout();
    // Discard any buffered push-nav intent — it belonged to the previous
    // session and would otherwise navigate the next user into a stranger's
    // channel after re-login.
    clearPendingPushNav();
  }
});

// Persist custom emoji data to localStorage so it survives page refreshes.
// Also subscribes to auth changes to clear the cache on logout.
initEmojiCachePersistence();

// Cross-tab logout: when another tab tears down its session (logout),
// clear auth locally so this tab also logs out.
function reconcile() {
  const { isAuthenticated, owner } = useAuthStore.getState();
  if (isAuthenticated && owner) void currentAuth(owner).catch(() => {});
}
onCrossTabTeardown(reconcile);
window.addEventListener('storage', (e) => {
  if (
    e.key === null ||
    [
      'meza:access_token',
      'meza:refresh_token',
      'meza:user',
      'meza:origin_auth_format',
    ].includes(e.key)
  )
    reconcile();
});

// Initialize Capacitor when running inside a native shell.
if (isCapacitor()) {
  import('./capacitor-init.ts')
    .then(({ initCapacitor }) => initCapacitor())
    .catch((err) => console.error('Capacitor init failed:', err));
} else if (!isElectron()) {
  // Web: register for push notifications.
  import('./push-adapter.ts')
    .then(({ WebPushAdapter }) => startPushRegistration(new WebPushAdapter()))
    .catch((err) => console.error('Push init failed:', err));
}

// Initialize auto-update listeners when running inside Electron.
if (isElectron()) {
  initUpdateListeners();
}

// Badge sync: show unread count on desktop dock/taskbar or mobile app icon.
if (isElectron()) {
  const badgeAdapter = new ElectronBadgeAdapter();
  if (useAuthStore.getState().isAuthenticated) {
    startBadgeSync(badgeAdapter);
  }
  useAuthStore.subscribe((state, prevState) => {
    if (state.isAuthenticated && !prevState.isAuthenticated) {
      startBadgeSync(badgeAdapter);
    } else if (!state.isAuthenticated && prevState.isAuthenticated) {
      stopBadgeSync();
    }
  });
}

// Handle PUSH_NAVIGATE messages from the push service worker (web).
navigator.serviceWorker?.addEventListener('message', (event) => {
  if (event.data?.type === 'PUSH_NAVIGATE' && event.data.channelId) {
    navigateFromPush({
      kind: event.data.kind,
      channel_id: event.data.channelId,
      user_id: event.data.userId,
    });
  }
});

function AppRoot() {
  const generation = useAuthStore((s) => s.sessionGeneration);
  return <App key={generation} />;
}
function App() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const closing = useAuthStore((s) => s.closing);
  const hasPendingInvite = useInviteStore((s) => !!s.pendingCode);

  // Wait for the E2EE session to be ready before rendering Shell.
  // This prevents a brief flash of the chat UI that immediately vanishes
  // when bootstrap fails (e.g. new tab with no peer to share session key).
  const [sessionReady, setSessionReady] = useState(isSessionReady());
  // Media URLs carry the media token, not the access token. Hold the shell
  // until it is in hand (or the server can't give one, or a few seconds
  // passed), so the first images don't use the access-token fallback. The
  // E2EE bootstrap above usually takes longer anyway.
  const mediaTokenSettled = useMediaTokenStore((s) => s.settled);
  const [mediaTokenWaitOver, setMediaTokenWaitOver] = useState(false);
  useEffect(() => {
    if (!isAuthenticated) return;
    setMediaTokenWaitOver(false);
    void prefetchMediaToken();
    const timer = setTimeout(() => setMediaTokenWaitOver(true), 3_000);
    return () => clearTimeout(timer);
  }, [isAuthenticated]);
  const mediaReady = mediaTokenSettled || mediaTokenWaitOver;
  // biome-ignore lint/correctness/useExhaustiveDependencies: isAuthenticated is intentionally included to re-register the listener after a teardown/re-auth cycle clears readyListeners
  useEffect(() => {
    if (sessionReady) return;
    // Check synchronously — the global flag may already be true if bootstrap
    // completed while a teardown/re-auth cycle cleared the previous listener.
    if (isSessionReady()) {
      setSessionReady(true);
      return;
    }
    return onSessionReady(() => setSessionReady(true));
  }, [sessionReady, isAuthenticated]);

  // Drain a push-nav intent buffered by a notification or deep-link tap
  // that arrived before Shell could mount. The buffer carries kind +
  // channel_id + user_id; navigateFromPush re-runs the cross-account
  // user_id check at drain time. Re-runs on fresh login.
  useEffect(() => {
    if (!sessionReady || !isAuthenticated) return;
    const intent = consumePendingPushNav();
    if (intent) navigateFromPush(intent);
  }, [sessionReady, isAuthenticated]);

  // If authenticated but session hasn't become ready after a timeout,
  // something went wrong (e.g. crypto bootstrap failed silently). Force
  // re-login so the user isn't stuck on a blank screen.
  useEffect(() => {
    if (sessionReady || !isAuthenticated) return;
    // Longer timeout on mobile — IndexedDB can be slower on Android WebViews
    const timeoutMs = isCapacitor() ? 15_000 : 8_000;
    const owner = useAuthStore.getState().owner;
    const timer = setTimeout(() => {
      if (!isSessionReady()) {
        console.warn(
          '[Meza] E2EE session bootstrap timed out — detaching this tab',
        );
        if (owner) detachAuth(owner, 'Session setup timed out. Sign in again.');
      }
    }, timeoutMs);
    return () => clearTimeout(timer);
  }, [sessionReady, isAuthenticated]);

  let content: React.ReactNode;
  if (isAuthenticated && sessionReady && mediaReady)
    content = (
      <>
        <Shell />
        <DeepLinkInviteOverlay />
      </>
    );
  else if (closing) content = <p>Signing out…</p>;
  else if (hasPendingInvite) content = <InviteLanding />;
  else if (!isAuthenticated) content = <LandingPage />;
  else {
    // Authenticated but session not ready yet — show a loading state
    content = (
      <div className="flex flex-1 items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-current border-t-transparent text-text-muted" />
          <span className="text-sm text-text-muted">
            Setting up encryption…
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden">
      <TitleBar />
      {content}
    </div>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<AppRoot />);
}
