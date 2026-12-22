import { create } from 'zustand';
import { useGatewayStore } from '../store/gateway.ts';

/**
 * Goes up each time what failed is worth another try, such as an image whose
 * download the system cut off in the background: the app is back in front
 * (from another app, the lock screen or a background tab), back online, or
 * connected to the gateway again. The reconnect is the late one: the network
 * may not be up yet when the app is shown, and the system sends no "online"
 * unless it knew it was offline.
 */
export const useRetrySignal = create<{ tries: number }>(() => ({
  tries: 0,
}));

let away = false;

/** The app left the front: the next return counts. */
export function noteAppLeft(): void {
  away = true;
}

/**
 * The app is back in front. Counted once however many sources report the
 * same return (visibilitychange, and Capacitor's appStateChange where the
 * WebView sends no visibilitychange).
 */
export function noteAppResumed(): void {
  if (!away) return;
  away = false;
  bump();
}

function bump(): void {
  useRetrySignal.setState((s) => ({ tries: s.tries + 1 }));
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') noteAppResumed();
    else noteAppLeft();
  });
  window.addEventListener('online', bump);
}

useGatewayStore.subscribe((state, previous) => {
  if (state.status === 'connected' && previous.status !== 'connected') bump();
});
