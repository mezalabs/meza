/**
 * Message encryption and decryption for static channel key E2EE.
 *
 * Wire format:
 *   Cleartext: key_version (uint32)
 *   Encrypted payload (AES-256-GCM with channel key):
 *     nonce(12) || ciphertext(signature(64) + content + auth_tag(16))
 *
 * Flow:
 *   Encrypt: sign(content) → encrypt(signature || content) → { keyVersion, data }
 *   Decrypt: decrypt(data) → verify(signature, content) → content
 *
 * Stateless and idempotent — no ratchet state, no process_message.
 */

import { sanitizeFilename } from '../utils/safeText.ts';
import { buildContextAAD, PURPOSE_MESSAGE } from './aad.ts';
import { getChannelKey, getLatestKeyVersion } from './channel-keys.ts';
import {
  decryptPayload,
  encryptPayload,
  signMessage,
  verifySignature,
} from './primitives.ts';
import { getIdentity } from './session.ts';

const SIGNATURE_SIZE = 64;

// --- Content format ---

/**
 * Version prefix for the JSON message format.
 * Messages starting with this byte are parsed as JSON.
 * Messages without it are treated as legacy raw UTF-8.
 */
const FORMAT_V1 = 0x01;

export interface AttachmentMeta {
  /** Base64-encoded micro-thumbnail bytes */
  mt: string;
  /** Original filename */
  fn: string;
  /** Original content type (MIME) */
  ct: string;
  /**
   * 1 for an animated image, 0 for a still one. Absent for anything else,
   * and for images sent before clients wrote it.
   */
  an?: 0 | 1;
}

/** A share of a kept Space file, by stable entry ID (same channel only). */
export interface SpaceRef {
  /** Space entry ID */
  e: string;
  /** Display name when shared; the live name is resolved on render */
  n: string;
}

interface ContentJson {
  /** Message text */
  t: string;
  /** Attachment metadata keyed by attachment ID */
  a?: Record<string, AttachmentMeta>;
  /** Space references. Older clients ignore this and show `t`. */
  s?: SpaceRef[];
  /** `t` is generated fallback text for `s`, not something the sender typed */
  sf?: 1;
}

/** Most Space references one message may carry. */
export const MAX_SPACE_REFS = 10;

/**
 * Build encrypted content bytes with optional attachment metadata and Space
 * references. Always uses the V1 JSON format (0x01 prefix + JSON). Space
 * references with no text get a generated fallback line for clients that
 * cannot render them.
 */
export function buildMessageContent(
  text: string,
  attachments?: Map<
    string,
    {
      microThumb: Uint8Array;
      filename: string;
      contentType: string;
      /** Images only: whether it animates. */
      animated?: boolean;
    }
  >,
  spaceRefs?: { entryId: string; name: string }[],
): Uint8Array {
  const json: ContentJson = { t: text };

  if (spaceRefs && spaceRefs.length > 0) {
    if (spaceRefs.length > MAX_SPACE_REFS) {
      throw new Error(
        `a message carries at most ${MAX_SPACE_REFS} Space files`,
      );
    }
    json.s = spaceRefs.map((r) => ({ e: r.entryId, n: r.name }));
    setText(json, text);
  }

  if (attachments && attachments.size > 0) {
    const a: Record<string, AttachmentMeta> = {};
    for (const [id, meta] of attachments) {
      a[id] = {
        mt: uint8ToBase64(meta.microThumb),
        fn: meta.filename,
        ct: meta.contentType,
        ...(meta.animated === undefined ? {} : { an: meta.animated ? 1 : 0 }),
      };
    }
    json.a = a;
  }

  return encodeV1(json);
}

/**
 * Set the text, keeping the rule for a share with none: it gets a generated
 * line for clients that cannot render its references, marked as generated.
 */
function setText(json: Partial<ContentJson>, text: string): void {
  json.t = text;
  delete json.sf;
  const refs = text ? undefined : parseSpaceRefs(json.s);
  if (refs) {
    json.t = `Shared from this channel's Space: ${refs.map((r) => r.n).join(', ')}`;
    json.sf = 1;
  }
}

function encodeV1(json: object): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const result = new Uint8Array(1 + jsonBytes.length);
  result[0] = FORMAT_V1;
  result.set(jsonBytes, 1);
  return result;
}

/**
 * Content for an edited message: the stored content with only its text
 * replaced. The stored JSON is carried over as it is, so attachment details,
 * Space references and fields this version doesn't know all survive.
 *
 * An empty `text` removes a caption. A Space share then gets its generated
 * fallback line back, marked as generated; typing a caption drops the mark.
 *
 * Throws rather than drop what it can't read: content still encrypted,
 * malformed, or in a format newer than this version.
 */
export function buildEditedContent(
  stored: { encryptedContent: Uint8Array; keyVersion: number },
  text: string,
): Uint8Array {
  const json = readContentJson(stored);
  setText(json, text);
  return encodeV1(json);
}

/** Whether buildEditedContent can edit this message without losing anything. */
export function canEditContent(stored: {
  encryptedContent: Uint8Array;
  keyVersion: number;
}): boolean {
  try {
    readContentJson(stored);
    return true;
  } catch {
    return false;
  }
}

function uneditable(reason: string): Error {
  return new Error(`message cannot be edited: ${reason}`);
}

/** Stored content as JSON, unchecked fields included. Legacy text has none. */
function readContentJson(stored: {
  encryptedContent: Uint8Array;
  keyVersion: number;
}): Partial<ContentJson> {
  if (stored.keyVersion > 0) throw uneditable('not decrypted');
  const content = stored.encryptedContent;
  // Legacy text starts with no control character but whitespace, so another
  // one is a format byte from a newer version.
  const first = content[0];
  if (
    first < 0x20 &&
    first !== FORMAT_V1 &&
    ![0x09, 0x0a, 0x0d].includes(first)
  )
    throw uneditable('unknown format');

  let json: unknown;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    if (first !== FORMAT_V1) return { t: decoder.decode(content) };
    json = JSON.parse(decoder.decode(content.subarray(1)));
  } catch {
    throw uneditable('malformed content');
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw uneditable('malformed content');
  }
  const fields = json as Partial<ContentJson>;
  if (fields.t !== undefined && typeof fields.t !== 'string') {
    throw uneditable('unknown text format');
  }
  return fields;
}

/** An attachment's details from decrypted message JSON, checked and decoded. */
export interface AttachmentInfo {
  filename?: string;
  contentType?: string;
  microThumbnail?: Uint8Array;
  /** Whether the image animates; undefined when the sender didn't say. */
  animated?: boolean;
}

export interface ParsedMessageContent {
  text: string;
  /** Keyed by attachment ID */
  attachmentMeta?: Map<string, AttachmentInfo>;
  spaceRefs?: SpaceRef[];
  /** text was generated for clients that cannot render spaceRefs */
  textIsFallback?: boolean;
}

/**
 * Build content that shares kept Space files. Readers on clients without
 * Spaces see the fallback line; Spaces-aware clients render each reference
 * from its live entry and can hide that line.
 */
export function buildSpaceShareContent(
  refs: { entryId: string; name: string }[],
  caption = '',
): Uint8Array {
  if (refs.length === 0) {
    throw new Error(`a share carries 1–${MAX_SPACE_REFS} files`);
  }
  return buildMessageContent(caption, undefined, refs);
}

function parseSpaceRefs(raw: unknown): SpaceRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SpaceRef[] = [];
  for (const r of raw.slice(0, MAX_SPACE_REFS)) {
    if (
      r &&
      typeof r === 'object' &&
      typeof (r as SpaceRef).e === 'string' &&
      (r as SpaceRef).e.length > 0 &&
      (r as SpaceRef).e.length <= 64
    ) {
      const n = (r as SpaceRef).n;
      out.push({ e: (r as SpaceRef).e, n: typeof n === 'string' ? n : '' });
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Check and decode `a`, the attachment metadata. The sender's client wrote
 * it, so anything that isn't the expected shape is left out rather than
 * passed on: a non-string name or type, a malformed micro-thumbnail.
 */
function parseAttachmentMeta(
  raw: unknown,
): Map<string, AttachmentInfo> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = new Map<string, AttachmentInfo>();
  for (const [id, meta] of Object.entries(raw)) {
    if (!meta || typeof meta !== 'object') continue;
    const { fn, ct, mt, an } = meta as Record<string, unknown>;
    out.set(id, {
      // The sender picked the name: strip what could disguise it (a
      // right-to-left override hiding ".exe") before anything shows it.
      filename: typeof fn === 'string' && fn ? sanitizeFilename(fn) : undefined,
      contentType: typeof ct === 'string' && ct ? ct : undefined,
      microThumbnail: decodeMicroThumb(mt),
      animated: an === 1 ? true : an === 0 ? false : undefined,
    });
  }
  return out.size > 0 ? out : undefined;
}

/**
 * Parse decrypted content bytes.
 * Detects V1 JSON format (0x01 prefix) vs legacy raw UTF-8.
 */
export function parseMessageContent(content: Uint8Array): ParsedMessageContent {
  if (content.length === 0) {
    return { text: '' };
  }

  if (content[0] === FORMAT_V1) {
    const jsonStr = new TextDecoder().decode(content.subarray(1));
    const json = JSON.parse(jsonStr) as ContentJson;
    const spaceRefs = parseSpaceRefs(json.s);
    return {
      // The sender's JSON: nothing says it is well-formed.
      text: typeof json.t === 'string' ? json.t : '',
      attachmentMeta: parseAttachmentMeta(json.a),
      ...(spaceRefs ? { spaceRefs, textIsFallback: json.sf === 1 } : {}),
    };
  }

  // Legacy: raw UTF-8 text
  return { text: new TextDecoder().decode(content) };
}

/**
 * Safely parse message content bytes to text, with fallback for corrupt V1 data.
 * Use this at render time to avoid raw JSON leaking to the UI.
 */
export function safeParseMessageText(content: Uint8Array): string {
  try {
    return parseMessageContent(content).text;
  } catch {
    return new TextDecoder().decode(content);
  }
}

// --- Base64 helpers ---

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUint8(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/**
 * Largest micro-thumbnail accepted from a message. The client draws a ≤20 px
 * WebP of a few hundred bytes; anything far larger is not one.
 */
export const MAX_MICRO_THUMB_BYTES = 8 * 1024;

/**
 * Decode an attachment's `mt` (base64 micro-thumbnail) from decrypted message
 * JSON. The sender controls it, so a missing, non-string, malformed or
 * oversized value gives undefined rather than throwing: the attachment then
 * renders without the blurred placeholder.
 */
export function decodeMicroThumb(mt: unknown): Uint8Array | undefined {
  if (typeof mt !== 'string' || mt.length === 0) return undefined;
  // Base64 of MAX_MICRO_THUMB_BYTES, so an oversized one isn't decoded.
  if (mt.length > Math.ceil(MAX_MICRO_THUMB_BYTES / 3) * 4) return undefined;
  try {
    const bytes = base64ToUint8(mt);
    return bytes.length > 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

export interface EncryptedMessage {
  keyVersion: number;
  /** nonce(12) || ciphertext(signature(64) + content + auth_tag(16)) */
  data: Uint8Array;
}

/**
 * Encrypt a message for a channel using sign-then-encrypt.
 *
 * 1. Get the current channel key and version
 * 2. Sign the content with the identity Ed25519 key
 * 3. Build payload: signature(64) || content
 * 4. Encrypt with AES-256-GCM using the channel key
 */
export async function encryptMessage(
  channelId: string,
  content: Uint8Array,
): Promise<EncryptedMessage> {
  const identity = getIdentity();
  if (!identity) {
    throw new Error('E2EE session not initialized');
  }

  const keyVersion = getLatestKeyVersion(channelId);
  if (keyVersion === null) {
    throw new Error(`No channel key available for ${channelId}`);
  }

  const channelKey = await getChannelKey(channelId, keyVersion);

  // Sign content
  const signature = signMessage(identity.secretKey, content);

  // Build payload: signature(64) || content
  const payload = new Uint8Array(SIGNATURE_SIZE + content.length);
  payload.set(signature, 0);
  payload.set(content, SIGNATURE_SIZE);

  // Encrypt payload with AAD binding to channel + key version
  const aad = buildContextAAD(PURPOSE_MESSAGE, channelId, keyVersion);
  const data = await encryptPayload(channelKey, payload, aad);

  return { keyVersion, data };
}

/**
 * Decrypt a message from a channel using decrypt-then-verify.
 *
 * 1. Get the channel key by version
 * 2. Decrypt AES-256-GCM to recover payload
 * 3. Split payload into signature(64) and content
 * 4. Verify Ed25519 signature against sender's public key
 */
export async function decryptMessage(
  channelId: string,
  keyVersion: number,
  data: Uint8Array,
  senderPublicKey: Uint8Array,
): Promise<Uint8Array> {
  const channelKey = await getChannelKey(channelId, keyVersion);

  // Decrypt payload with AAD binding
  const aad = buildContextAAD(PURPOSE_MESSAGE, channelId, keyVersion);
  const payload = await decryptPayload(channelKey, data, aad);

  if (payload.length < SIGNATURE_SIZE) {
    throw new Error('Decrypted payload too short');
  }

  // Split: signature(64) || content
  const signature = payload.slice(0, SIGNATURE_SIZE);
  const content = payload.slice(SIGNATURE_SIZE);

  // Verify signature
  if (!verifySignature(senderPublicKey, signature, content)) {
    throw new Error('Message signature verification failed');
  }

  return content;
}
