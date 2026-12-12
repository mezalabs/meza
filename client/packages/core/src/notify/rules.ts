/**
 * Notification rules: which messages notify, and which count as mentions.
 *
 * Mirrors server/internal/notifyprefs (push delivery); keep the two in step.
 * Settings live at four scopes: global, server, category and channel (DMs and
 * group DMs are channels with no server). The level comes from the most
 * specific scope that sets one: channel > category > server > global, and
 * "all" when none does. A mute on the channel, its category or its server
 * silences the message, except for a direct @mention while the level is not
 * "nothing". Servers also carry the suppress flags and the mobile push switch.
 */

export type NotifyLevel = 'all' | 'mentions_only' | 'nothing';
export type NotifyScope = 'global' | 'server' | 'category' | 'channel';

export interface NotifyPref {
  scopeType: NotifyScope;
  scopeId: string;
  /** '' inherits from the scope above. */
  level: NotifyLevel | '';
  muted: boolean;
  /** Epoch ms; undefined while muted means "until I turn it back on". */
  muteEndsAt?: number;
  suppressEveryone: boolean;
  suppressRoles: boolean;
  mobilePush: boolean;
}

export interface ScopedPrefs {
  global?: NotifyPref;
  server?: NotifyPref;
  category?: NotifyPref;
  channel?: NotifyPref;
}

export interface ResolvedPrefs {
  level: NotifyLevel;
  /** Where the level came from; 'default' when no scope sets one. */
  levelFrom: NotifyScope | 'default';
  muted: boolean;
  suppressEveryone: boolean;
  suppressRoles: boolean;
  mobilePush: boolean;
}

export interface MessageFacts {
  /** DM or group DM: every message counts as a mention. */
  isDM: boolean;
  directMention: boolean;
  everyone: boolean;
  /** A role the user holds was mentioned. */
  roleMention: boolean;
}

export interface NotifyDecision {
  notify: boolean;
  mention: boolean;
}

export function prefKey(scopeType: NotifyScope, scopeId: string): string {
  return `${scopeType}:${scopeId}`;
}

export function defaultPref(
  scopeType: NotifyScope,
  scopeId: string,
): NotifyPref {
  return {
    scopeType,
    scopeId,
    level: '',
    muted: false,
    suppressEveryone: false,
    suppressRoles: false,
    mobilePush: true,
  };
}

/** Whether the pref silences its scope at `now`. */
export function isMutedAt(p: NotifyPref | undefined, now: number): boolean {
  if (!p?.muted) return false;
  return p.muteEndsAt === undefined || p.muteEndsAt > now;
}

/** True when the pref says nothing beyond the defaults. */
export function isDefaultPref(p: NotifyPref): boolean {
  return (
    p.level === '' &&
    !p.muted &&
    !p.suppressEveryone &&
    !p.suppressRoles &&
    p.mobilePush
  );
}

export function resolvePrefs(s: ScopedPrefs, now: number): ResolvedPrefs {
  let level: NotifyLevel = 'all';
  let levelFrom: ResolvedPrefs['levelFrom'] = 'default';
  for (const p of [s.channel, s.category, s.server, s.global]) {
    if (p?.level) {
      level = p.level;
      levelFrom = p.scopeType;
      break;
    }
  }
  return {
    level,
    levelFrom,
    muted:
      isMutedAt(s.channel, now) ||
      isMutedAt(s.category, now) ||
      isMutedAt(s.server, now),
    suppressEveryone: s.server?.suppressEveryone ?? false,
    suppressRoles: s.server?.suppressRoles ?? false,
    mobilePush: s.server?.mobilePush ?? true,
  };
}

/**
 * - "nothing" never notifies.
 * - A muted scope notifies only for a direct @mention of the user;
 *   @everyone, role mentions and DMs stay silent.
 * - "mentions_only" notifies for mentions; DMs count as mentions.
 * - "all" notifies for everything.
 * Suppressed @everyone and role mentions count as ordinary messages.
 */
export function decideNotify(
  r: ResolvedPrefs,
  m: MessageFacts,
): NotifyDecision {
  const mention =
    m.isDM ||
    m.directMention ||
    (m.everyone && !r.suppressEveryone) ||
    (m.roleMention && !r.suppressRoles);

  if (r.level === 'nothing') return { notify: false, mention: false };
  if (r.muted) {
    return m.directMention
      ? { notify: true, mention: true }
      : { notify: false, mention: false };
  }
  if (r.level === 'mentions_only') return { notify: mention, mention };
  return { notify: true, mention };
}

/** The earliest future mute end among the prefs, to re-evaluate then. */
export function nextMuteExpiry(
  prefs: Iterable<NotifyPref>,
  now: number,
): number | undefined {
  let next: number | undefined;
  for (const p of prefs) {
    if (p.muted && p.muteEndsAt !== undefined && p.muteEndsAt > now) {
      if (next === undefined || p.muteEndsAt < next) next = p.muteEndsAt;
    }
  }
  return next;
}
