// Test-only platform for independent production store/transport instances.
import { IDBFactory } from 'fake-indexeddb';
import { vi } from 'vitest';
import { _resetForTesting } from '../crypto/storage.ts';
import { hydrateAuth, useAuthStore } from '../store/auth.ts';
export async function initTestAuth() {
  _resetForTesting();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('document', {
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal('window', {
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: 'https://auth.invalid' },
  });
  useAuthStore.setState({ ...useAuthStore.getInitialState() });
  await hydrateAuth();
}
