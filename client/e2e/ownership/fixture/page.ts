import { OriginOwnership } from '../../../packages/core/src/auth/ownership.ts';
import {
  getCryptoDB,
  STORE_KEY_BUNDLE,
} from '../../../packages/core/src/crypto/storage.ts';

const repo = new OriginOwnership(location.origin);
type Session = Awaited<ReturnType<typeof repo.restore>>;
let local: Session;
let savedMetadata: unknown;
const tuple = (label: string) => ({
  accessToken: `${label}-a`,
  refreshToken: `${label}-r`,
  userJson: JSON.stringify({ id: label, username: label, connections: [] }),
});
async function metadata(capture: boolean) {
  const db = await getCryptoDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_KEY_BUNDLE, 'readwrite');
    const store = tx.objectStore(STORE_KEY_BUNDLE);
    if (capture) {
      const req = store.get('origin-auth/v1');
      req.onsuccess = () => {
        savedMetadata = req.result;
      };
    } else {
      store.put(savedMetadata);
    }
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(new Error('fixture metadata unavailable'));
  });
}
const proof = {
  async restore() {
    local = await repo.restore();
    return local.status;
  },
  async login(label: string) {
    local = await repo.replace(local.owner, tuple(label));
  },
  matches(pair: string, user: string) {
    return (
      local.status === 'active' &&
      local.tuple.accessToken === `${pair}-a` &&
      local.tuple.refreshToken === `${pair}-r` &&
      local.tuple.userJson === tuple(user).userJson
    );
  },
  async refresh(
    action: 'exchange' | 'reserve-only' | 'bounded-wait' = 'exchange',
  ) {
    if (local.status !== 'active') return 'denied';
    const original = local;
    try {
      const claim = await repo.reserve(original, true);
      document.body.dataset.role = claim.kind;
      if (claim.kind === 'send') {
        if (action === 'reserve-only') return 'reserved';
        const response = await fetch('/exchange', { method: 'POST' });
        local = await repo.finish(
          claim.ticket,
          response.ok
            ? { accessToken: 'next-a', refreshToken: 'next-r' }
            : null,
        );
      } else if (claim.kind === 'wait') {
        local = await repo.wait(
          claim.ticket,
          action === 'bounded-wait' ? 100 : 5000,
        );
      } else {
        local = claim.session;
      }
      return local.status;
    } catch (err) {
      return err instanceof Error && err.message.startsWith('Refresh stalled')
        ? 'stalled'
        : 'denied';
    }
  },
  async interruptedLogin() {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'meza:refresh_token')
        throw new Error('injected write failure');
      write.call(this, key, value);
    };
    try {
      await repo.replace(local.owner, tuple('interrupted'));
      return false;
    } catch {
      return true;
    } finally {
      Storage.prototype.setItem = write;
    }
  },
  metadata,
};
declare global {
  interface Window {
    proof: typeof proof;
  }
}
window.proof = proof;
