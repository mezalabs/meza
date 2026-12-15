import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const ACCESS = 'meza:access_token';
const REFRESH = 'meza:refresh_token';
const USER = 'meza:user';

/**
 * Transient only. The three legacy slots remain the only persisted bearer copy
 * of these; the narrower media token (api/media-token.ts) has its own slot.
 */
export interface Tuple {
  accessToken: string;
  refreshToken: string;
  userJson: string;
}

export function readSlots(): Tuple | null {
  const accessToken = localStorage.getItem(ACCESS);
  const refreshToken = localStorage.getItem(REFRESH);
  const userJson = localStorage.getItem(USER);
  return accessToken && refreshToken && userJson
    ? { accessToken, refreshToken, userJson }
    : null;
}

export function installPair(pair: Pick<Tuple, 'accessToken' | 'refreshToken'>) {
  localStorage.setItem(ACCESS, pair.accessToken);
  localStorage.setItem(REFRESH, pair.refreshToken);
}

export function installTuple(tuple: Tuple) {
  installPair(tuple);
  localStorage.setItem(USER, tuple.userJson);
}

export function discardSlots() {
  for (const key of [ACCESS, REFRESH, USER]) localStorage.removeItem(key);
}

export function commitment(api: string, owner: string, tuple: Tuple) {
  const hash = sha256.create();
  const encoder = new TextEncoder();
  for (const part of [
    'meza:auth/1',
    api,
    owner,
    tuple.accessToken,
    tuple.refreshToken,
    tuple.userJson,
  ]) {
    const bytes = encoder.encode(part);
    const length = new DataView(new ArrayBuffer(4));
    length.setUint32(0, bytes.length);
    hash.update(new Uint8Array(length.buffer)).update(bytes);
  }
  return bytesToHex(hash.digest());
}

function claims(jwt: string) {
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p)))
    return null;
  return JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
}

// Only a consistency check before disclosing a legacy token to a user-typed
// origin. Authorization comes from the host verifying the home assertion.
export function isBaseSpokeRefresh(
  token: string,
  origin: string,
  shadowId: string,
) {
  try {
    const c = claims(token);
    return (
      c?.typ === 'refresh' &&
      c.is_federated === true &&
      c.sub === shadowId &&
      new URL(c.iss).origin === origin &&
      c.exp * 1000 > Date.now()
    );
  } catch {
    return false;
  }
}
// Consistency only, not JWT authentication. The legacy tuple has no commitment.
export function canMigrate(tuple: Tuple, api: string): boolean {
  try {
    const user = JSON.parse(tuple.userJson);
    const access = claims(tuple.accessToken);
    const refresh = claims(tuple.refreshToken);
    return (
      typeof user?.id === 'string' &&
      !!user.id &&
      typeof user.username === 'string' &&
      Array.isArray(user.connections) &&
      access?.sub === user.id &&
      refresh?.sub === user.id &&
      typeof access.device_id === 'string' &&
      !!access.device_id &&
      access.device_id === refresh.device_id &&
      access.typ === undefined &&
      refresh.typ === 'refresh' &&
      !access.is_federated &&
      !refresh.is_federated &&
      access.iss === refresh.iss &&
      (access.iss === undefined || access.iss === '' || access.iss === api) &&
      Number.isFinite(access.exp) &&
      Number.isFinite(refresh.exp) &&
      refresh.exp * 1000 > Date.now()
    );
  } catch {
    return false;
  }
}
