import { describe, expect, it } from 'vitest';
import {
  continuesWebhookGroup,
  parseWebhookContent,
  WEBHOOK_GROUP_SECONDS,
} from './webhookContent.ts';

const WEBHOOK = 6;
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

function msg(
  seconds: number,
  content: Record<string, unknown> = {},
  type = WEBHOOK,
) {
  return {
    type,
    encryptedContent: enc({
      webhook_id: 'w1',
      webhook_name: 'GitHub',
      ...content,
    }),
    createdAt: { seconds: BigInt(seconds) },
  };
}

describe('parseWebhookContent', () => {
  it('parses webhook JSON and caches per buffer', () => {
    const raw = enc({ webhook_id: 'w1', webhook_name: 'n' });
    const a = parseWebhookContent(raw);
    expect(a?.webhook_id).toBe('w1');
    expect(parseWebhookContent(raw)).toBe(a);
  });

  it('returns null for anything else', () => {
    expect(parseWebhookContent(new TextEncoder().encode('nope'))).toBeNull();
    expect(parseWebhookContent(enc({ webhook_id: 1 }))).toBeNull();
  });
});

describe('continuesWebhookGroup', () => {
  it('groups the same webhook within ten minutes', () => {
    expect(continuesWebhookGroup(msg(0), msg(60), WEBHOOK)).toBe(true);
    expect(
      continuesWebhookGroup(msg(0), msg(WEBHOOK_GROUP_SECONDS - 1), WEBHOOK),
    ).toBe(true);
  });

  it('starts a new group after ten minutes', () => {
    expect(
      continuesWebhookGroup(msg(0), msg(WEBHOOK_GROUP_SECONDS), WEBHOOK),
    ).toBe(false);
  });

  it('starts a new group for another webhook or name', () => {
    expect(
      continuesWebhookGroup(msg(0), msg(1, { webhook_id: 'w2' }), WEBHOOK),
    ).toBe(false);
    expect(
      continuesWebhookGroup(msg(0), msg(1, { username: 'Deploys' }), WEBHOOK),
    ).toBe(false);
  });

  it('never groups with other message types or out of order', () => {
    expect(continuesWebhookGroup(msg(0, {}, 0), msg(1), WEBHOOK)).toBe(false);
    expect(continuesWebhookGroup(undefined, msg(1), WEBHOOK)).toBe(false);
    expect(continuesWebhookGroup(msg(10), msg(5), WEBHOOK)).toBe(false);
  });
});
