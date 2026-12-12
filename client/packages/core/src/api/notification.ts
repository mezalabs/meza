import { timestampDate, timestampFromMs } from '@bufbuild/protobuf/wkt';
import { createClient } from '@connectrpc/connect';
import {
  type NotificationPreference,
  NotificationService,
} from '@meza/gen/meza/v1/notification_pb.ts';
import type { NotifyLevel, NotifyPref, NotifyScope } from '../notify/rules.ts';
import { transport } from './client.ts';

const notificationClient = createClient(NotificationService, transport);

const SCOPES: NotifyScope[] = ['global', 'server', 'category', 'channel'];
const LEVELS: NotifyLevel[] = ['all', 'mentions_only', 'nothing'];

/** Converts the wire form; unknown scopes or levels come back as undefined. */
export function notifyPrefFromProto(
  p: NotificationPreference,
): NotifyPref | undefined {
  if (!SCOPES.includes(p.scopeType as NotifyScope)) return undefined;
  const level = LEVELS.includes(p.level as NotifyLevel)
    ? (p.level as NotifyLevel)
    : '';
  return {
    scopeType: p.scopeType as NotifyScope,
    scopeId: p.scopeId,
    level,
    muted: p.muted,
    muteEndsAt:
      p.muted && p.muteEndsAt
        ? timestampDate(p.muteEndsAt).getTime()
        : undefined,
    suppressEveryone: p.suppressEveryone,
    suppressRoles: p.suppressRoles,
    mobilePush: p.mobilePush,
  };
}

export async function getNotificationPreferences(): Promise<NotifyPref[]> {
  const res = await notificationClient.getNotificationPreferences({});
  return res.preferences
    .map(notifyPrefFromProto)
    .filter((p): p is NotifyPref => !!p);
}

/** Fields to change; anything left out keeps its stored value. */
export interface NotifyPrefPatch {
  level?: NotifyLevel | '';
  /** true with muteEndsAt undefined mutes until turned back on. */
  muted?: boolean;
  muteEndsAt?: number;
  suppressEveryone?: boolean;
  suppressRoles?: boolean;
  mobilePush?: boolean;
}

export async function updateNotificationPreference(
  scopeType: NotifyScope,
  scopeId: string,
  patch: NotifyPrefPatch,
): Promise<NotifyPref | undefined> {
  const res = await notificationClient.updateNotificationPreference({
    scopeType,
    scopeId,
    level: patch.level,
    muted: patch.muted,
    muteEndsAt:
      patch.muted && patch.muteEndsAt !== undefined
        ? timestampFromMs(patch.muteEndsAt)
        : undefined,
    suppressEveryone: patch.suppressEveryone,
    suppressRoles: patch.suppressRoles,
    mobilePush: patch.mobilePush,
  });
  return res.preference ? notifyPrefFromProto(res.preference) : undefined;
}

export async function getVAPIDPublicKey(): Promise<string> {
  const res = await notificationClient.getVAPIDPublicKey({});
  return res.publicKey;
}
