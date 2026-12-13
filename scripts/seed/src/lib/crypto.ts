/**
 * Crypto utilities for seed data.
 *
 * Imports key derivation and encryption from packages/core to stay in sync
 * with the client's actual crypto implementation. Only imports from modules
 * that are Node.js-compatible (no browser-only deps).
 */

export { deriveKeys, aesGcmEncrypt } from '@meza/core/crypto/keys.ts';
export {
  generateIdentityKeypair,
  serializeIdentity,
  generateChannelKey,
  wrapChannelKey,
  signMessage,
  encryptPayload,
} from '@meza/core/crypto/primitives.ts';
export {
  generateRecoveryPhrase,
  deriveRecoveryKey,
  deriveRecoveryVerifier,
  encryptRecoveryBundle,
} from '@meza/core/crypto/recovery.ts';
export {
  buildContextAAD,
  buildKeyWrapAAD,
  PURPOSE_MESSAGE,
  PURPOSE_FILE_KEY,
} from '@meza/core/crypto/aad.ts';

// buildMessageContent is inlined here because messages.ts imports browser-only
// modules (channel-keys.ts → session.ts). The format is simple:
// 0x01 || JSON({t: text, a?: {attachmentId: {mt, fn, ct}}}).
const FORMAT_V1 = 0x01;

export interface AttachmentMetaInput {
  /** Micro-thumbnail bytes (shown blurred while the thumbnail loads) */
  microThumb: Uint8Array;
  filename: string;
  contentType: string;
}

export function buildMessageContent(
  text: string,
  attachments?: Map<string, AttachmentMetaInput>,
): Uint8Array {
  const json: { t: string; a?: Record<string, { mt: string; fn: string; ct: string }> } = { t: text };
  if (attachments && attachments.size > 0) {
    json.a = {};
    for (const [id, m] of attachments) {
      json.a[id] = {
        mt: Buffer.from(m.microThumb).toString('base64'),
        fn: m.filename,
        ct: m.contentType,
      };
    }
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const result = new Uint8Array(1 + jsonBytes.length);
  result[0] = FORMAT_V1;
  result.set(jsonBytes, 1);
  return result;
}

/**
 * Generate a deterministic 16-byte salt from a username.
 * Uses SHA-256 truncated to 16 bytes so the same username always produces
 * the same salt, making seed data reproducible.
 */
export async function deterministicSalt(username: string): Promise<Uint8Array> {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`meza-seed-salt:${username}`),
  );
  return new Uint8Array(hash).slice(0, 16);
}
