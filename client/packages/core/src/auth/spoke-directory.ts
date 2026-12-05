import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { isBaseSpokeRefresh } from './credential-slots.ts';
// The active slot is the only persisted copy of the spoke credentials. A
// shadow user ID is NOT an origin principal. Only a committed, owner-checked
// join or explicitly verified recovery can establish the directory's account binding.
export const DIRECTORY_KEY = 'meza:federation';
export interface Membership {
  instanceUrl: string;
  serverId: string;
  shadowUserId: string;
  accessToken: string;
  refreshToken: string;
}
export type Entry = Membership & { joinId: string };
export type Directory = Record<string, Entry>;
// Base v1 entries have no joinId or authenticated home principal. Leave
// those bytes IN PLACE: neither boot nor a new login copies their bearers.
// Only installations sharing the old slot need a different active slot.
const ACTIVE_KEY = 'meza:federation:verified';
function baseDirectory(): Record<string, Membership> | null {
  const raw = localStorage.getItem(DIRECTORY_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const spokes = parsed?.state?.spokes;
    if (
      parsed?.version !== 1 ||
      !spokes ||
      typeof spokes !== 'object' ||
      Array.isArray(spokes)
    )
      return null;
    return Object.values(spokes).some(
      (s) => s && typeof s === 'object' && !('joinId' in s),
    )
      ? spokes
      : null;
  } catch {
    return null;
  }
}
function activeKey() {
  return localStorage.getItem(ACTIVE_KEY) !== null || baseDirectory()
    ? ACTIVE_KEY
    : DIRECTORY_KEY;
}
export function clearActiveDirectory() {
  // An explicit logout may erase this login's active credentials, but cannot
  // decide who owns the other, unverified memberships on this device.
  if (!baseDirectory()) localStorage.removeItem(DIRECTORY_KEY);
  localStorage.removeItem(ACTIVE_KEY);
}
export function recoveryOrigin(input: string) {
  const url = new URL(input);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (input !== url.origin && input !== `${url.origin}/`)
  )
    throw new Error('Enter an exact HTTPS server origin');
  return url.origin;
}
// Narrow lookup, never an enumeration for the caller. Do not return the old
// access token: only a fresh host-validated pair can become active.
export function baseCandidate(origin: string) {
  const directory = baseDirectory();
  if (!directory) return null;
  const key = directory[origin] ? origin : `${origin}/`;
  const entry = directory[key];
  if (
    !entry ||
    entry.instanceUrl !== key ||
    'joinId' in entry ||
    !entry.refreshToken ||
    !entry.serverId ||
    !entry.shadowUserId ||
    !isBaseSpokeRefresh(entry.refreshToken, origin, entry.shadowUserId)
  )
    return null;
  return {
    refreshToken: entry.refreshToken,
    serverId: entry.serverId,
    shadowUserId: entry.shadowUserId,
  };
}
export function forgetRecovered(origin: string, previous: string) {
  const directory = baseDirectory();
  if (!directory) return;
  for (const key of [origin, `${origin}/`])
    if (directory[key]?.refreshToken === previous) delete directory[key];
  if (Object.keys(directory).length)
    localStorage.setItem(
      DIRECTORY_KEY,
      JSON.stringify({ version: 1, state: { spokes: directory } }),
    );
  else localStorage.removeItem(DIRECTORY_KEY);
}
function seal(api: string, account: string, raw: string) {
  return bytesToHex(
    sha256(
      new TextEncoder().encode(
        JSON.stringify(['meza:directory/1', api, account, raw]),
      ),
    ),
  );
}
export function verifiedDirectory(
  api: string,
  account: string,
  expected?: string,
): Directory | null {
  if (!expected) return null;
  const raw = localStorage.getItem(activeKey());
  if (!raw || seal(api, account, raw) !== expected) return null;
  return JSON.parse(raw).state.spokes;
}
export function writeDirectory(
  api: string,
  account: string,
  spokes: Directory,
) {
  const raw = JSON.stringify({ state: { spokes }, version: 1 });
  localStorage.setItem(activeKey(), raw);
  return seal(api, account, raw);
}
export type SpokeMutation =
  | { kind: 'join'; spoke: Membership; recovering?: string }
  | { kind: 'remove'; instanceUrl: string; joinId: string }
  | {
      kind: 'rotate';
      instanceUrl: string;
      joinId: string;
      previous: string;
      accessToken: string;
      refreshToken: string;
    };
