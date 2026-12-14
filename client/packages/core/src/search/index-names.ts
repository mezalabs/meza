// search/index-names.ts — naming and reconcile decisions for the persisted
// per-channel search indexes. Pure: shared by the worker and its tests.

/** The worker's name, and the prefix of every index it owns. */
export function searchNamespace(owner: string): string {
  return `meza-index-${owner}-`;
}

/** True for a namespace minted by `searchNamespace` (a 32-hex owner). */
export function isSearchNamespace(name: string): boolean {
  return /^meza-index-[a-f0-9]{32}-$/.test(name);
}

/**
 * FlexSearch names its database `flexsearch:` plus the name it was given,
 * lowercased with anything outside [a-z0-9_-] dropped.
 */
export function indexDbName(namespace: string, channelId: string): string {
  return `flexsearch:${`${namespace}${channelId}`.toLowerCase().replace(/[^a-z0-9_-]/g, '')}`;
}

/**
 * A channel's key: the form its ID takes in the database name. Channel IDs
 * are ULIDs, so lowercasing loses nothing.
 */
export function channelKey(channelId: string): string {
  return channelId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

/** The channel key of one of this namespace's databases, or null. */
export function channelKeyFromDbName(
  namespace: string,
  dbName: string,
): string | null {
  const prefix = indexDbName(namespace, '');
  if (!dbName.startsWith(prefix)) return null;
  const key = dbName.slice(prefix.length);
  return key.length > 0 ? key : null;
}

/** What a persisted index records about itself. */
export interface IndexMeta {
  /** The channel's server; '' for a DM or group DM; null while unknown. */
  serverId: string | null;
  /** Newest message a completed backfill reached, or null before one. */
  newestId: string | null;
}

export interface IndexedChannel {
  key: string;
  meta: IndexMeta | null;
}

/**
 * After READY: the home server lists every channel it routes to this user
 * (server channels it can see, DMs and group DMs). An index for a channel
 * it no longer lists is stale, unless the channel belongs to a federated
 * server, which READY doesn't cover. An index whose server is unknown
 * goes too: it is a cache, and keeping it is the costlier mistake.
 */
export function staleAfterReady(
  indexed: readonly IndexedChannel[],
  readyChannelIds: Iterable<string>,
  federatedServerIds: ReadonlySet<string>,
): string[] {
  const listed = new Set<string>();
  for (const id of readyChannelIds) listed.add(channelKey(id));
  return indexed
    .filter(({ key, meta }) => {
      if (listed.has(key)) return false;
      const serverId = meta?.serverId;
      return !(serverId && federatedServerIds.has(serverId));
    })
    .map(({ key }) => key);
}

/**
 * After the server lists the channels of one server that this user can see
 * (`ViewChannel` resolved, overrides included): an index recorded under
 * that server for a channel it no longer lists is stale.
 */
export function staleForServer(
  indexed: readonly IndexedChannel[],
  serverId: string,
  visibleChannelIds: Iterable<string>,
): string[] {
  if (!serverId) return [];
  const visible = new Set<string>();
  for (const id of visibleChannelIds) visible.add(channelKey(id));
  return indexed
    .filter(({ key, meta }) => meta?.serverId === serverId && !visible.has(key))
    .map(({ key }) => key);
}

/** Validate a stored meta record; anything else reads as no record. */
export function parseMeta(value: unknown): IndexMeta | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.v !== 1) return null;
  const serverId =
    typeof v.serverId === 'string' || v.serverId === null ? v.serverId : null;
  const newestId = typeof v.newestId === 'string' ? v.newestId : null;
  return { serverId, newestId };
}

export function serializeMeta(meta: IndexMeta): Record<string, unknown> {
  return { v: 1, serverId: meta.serverId, newestId: meta.newestId };
}

/**
 * True for an index row that no longer refers to any message: FlexSearch
 * 0.8.212 leaves a term's row behind, with empty ID lists, when the last
 * message using it is removed, so the word stays on disk. Rows are ID lists
 * (tags) or lists of them per score bucket (terms), with holes.
 */
export function isEmptyIndexRow(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every(isEmptyIndexRow);
}
