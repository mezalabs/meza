// Whether the app is quitting, for handlers that would otherwise keep it open
// (close-to-tray, the update box). A global, so it survives module reloads.
// Kept free of `electron` imports so Vitest (node) can load it.

const KEY = '__mezaIsQuitting';

export function isQuitting(): boolean {
  return (globalThis as Record<string, unknown>)[KEY] === true;
}

export function setQuitting(quitting: boolean): void {
  (globalThis as Record<string, unknown>)[KEY] = quitting;
}
