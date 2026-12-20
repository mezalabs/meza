import type { WebhookEmbedData } from './WebhookEmbed.tsx';

/** The JSON a webhook message carries in place of encrypted content. */
export interface WebhookMessageContent {
  webhook_id: string;
  webhook_name: string;
  username?: string;
  /** An uploaded or signed path on Meza's media service. */
  avatar_url?: string;
  content?: string;
  embeds?: WebhookEmbedData[];
  /** "github" for messages formatted from GitHub events. */
  source?: string;
}

const parsed = new WeakMap<Uint8Array, WebhookMessageContent | null>();

/** Parses a webhook message's content once per buffer; null when invalid. */
export function parseWebhookContent(
  raw: Uint8Array,
): WebhookMessageContent | null {
  const hit = parsed.get(raw);
  if (hit !== undefined) return hit;
  let out: WebhookMessageContent | null = null;
  try {
    const data = JSON.parse(new TextDecoder().decode(raw));
    if (typeof data?.webhook_id === 'string') out = data;
  } catch {
    out = null;
  }
  parsed.set(raw, out);
  return out;
}

/** How long consecutive messages from one webhook stay in one group. */
export const WEBHOOK_GROUP_SECONDS = 10 * 60;

interface GroupableMessage {
  type: number;
  encryptedContent: Uint8Array;
  createdAt?: { seconds: bigint };
}

/**
 * Whether `msg` continues the group `prev` started: both are from the same
 * webhook under the same display name, less than ten minutes apart.
 */
export function continuesWebhookGroup(
  prev: GroupableMessage | undefined,
  msg: GroupableMessage,
  webhookType: number,
): boolean {
  if (!prev || prev.type !== webhookType || msg.type !== webhookType)
    return false;
  const a = parseWebhookContent(prev.encryptedContent);
  const b = parseWebhookContent(msg.encryptedContent);
  if (!a || !b || a.webhook_id !== b.webhook_id) return false;
  if (displayName(a) !== displayName(b)) return false;
  if (!prev.createdAt || !msg.createdAt) return false;
  const gap = Number(msg.createdAt.seconds - prev.createdAt.seconds);
  return gap >= 0 && gap < WEBHOOK_GROUP_SECONDS;
}

export function displayName(c: WebhookMessageContent): string {
  return c.username || c.webhook_name || 'Webhook';
}
