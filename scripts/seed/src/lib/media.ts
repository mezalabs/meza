/**
 * Uploads through the media service, the way the client makes them.
 *
 * Chat attachments follow client/packages/core/src/api/media.ts
 * (uploadEncryptedFile) and crypto/file-encryption.ts: a random per-file
 * AES-256-GCM key encrypts the file and its thumbnail, and that key is
 * wrapped with the channel key (AAD: PURPOSE_FILE_KEY, channel, version) and
 * prefixed with the key version. Those modules can't be imported here
 * (file-encryption.ts reaches the browser-only key cache), so the few lines
 * are repeated.
 *
 * Emoji and webhook avatars are not encrypted: the media service checks and
 * re-encodes them, as it does for the client.
 */

import { createHash, createHmac } from 'node:crypto';
import { UploadPurpose } from '../../../../client/gen/meza/v1/media_pb.ts';
import type { ChannelKeyInfo } from '../seeders/channel-keys.ts';
import type { SeededUser } from '../seeders/users.ts';
import type { SeedConfig } from './config.ts';
import { aesGcmEncrypt, buildContextAAD, encryptPayload, PURPOSE_FILE_KEY, type AttachmentMetaInput } from './crypto.ts';
import { createMediaClient } from './rpc.ts';

export interface SeedFile {
  filename: string;
  /** What a browser would report as the file's type */
  contentType: string;
  bytes: Uint8Array;
  /** Images and videos: the thumbnail the client would have drawn */
  thumb?: Uint8Array;
  /** Images and videos: the ≤20 px micro-thumbnail for the message JSON */
  micro?: Uint8Array;
  width?: number;
  height?: number;
  spoiler?: boolean;
}

export interface UploadedAttachment {
  attachmentId: string;
  meta: AttachmentMetaInput;
}

async function encryptFile(fileKey: Uint8Array, bytes: Uint8Array): Promise<Uint8Array> {
  const { ciphertext, iv } = await aesGcmEncrypt(fileKey, bytes);
  const out = new Uint8Array(iv.length + ciphertext.length);
  out.set(iv, 0);
  out.set(ciphertext, iv.length);
  return out;
}

async function wrapFileKey(channel: ChannelKeyInfo, fileKey: Uint8Array): Promise<Uint8Array> {
  const aad = buildContextAAD(PURPOSE_FILE_KEY, channel.channelId, channel.version);
  const wrapped = await encryptPayload(channel.key, fileKey, aad);
  const out = new Uint8Array(4 + wrapped.length);
  new DataView(out.buffer).setUint32(0, channel.version);
  out.set(wrapped, 4);
  return out;
}

async function put(url: string, contentType: string, body: Uint8Array): Promise<void> {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: body as BodyInit,
  });
  if (!res.ok) throw new Error(`upload PUT failed: ${res.status} ${await res.text()}`);
}

/** Encrypt and upload one chat attachment for `channel`, as `user`. */
export async function uploadEncrypted(
  config: SeedConfig,
  user: SeededUser,
  channel: ChannelKeyInfo,
  file: SeedFile,
): Promise<UploadedAttachment> {
  const media = createMediaClient(config, user.accessToken);
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  const encrypted = await encryptFile(fileKey, file.bytes);
  const encryptedThumb = file.thumb ? await encryptFile(fileKey, file.thumb) : null;

  const created = await media.createUpload({
    filename: file.filename,
    contentType: 'application/octet-stream',
    sizeBytes: BigInt(encrypted.length),
    purpose: UploadPurpose.CHAT_ATTACHMENT,
    originalContentType: file.contentType,
  });
  await put(created.uploadUrl, 'application/octet-stream', encrypted);
  if (encryptedThumb && created.thumbnailUploadUrl) {
    await put(created.thumbnailUploadUrl, 'application/octet-stream', encryptedThumb);
  }

  const done = await media.completeUpload({
    uploadId: created.uploadId,
    width: file.width ?? 0,
    height: file.height ?? 0,
    encryptedKey: await wrapFileKey(channel, fileKey),
    isSpoiler: file.spoiler ?? false,
  });
  return {
    attachmentId: done.attachmentId,
    meta: {
      microThumb: file.micro ?? new Uint8Array(),
      filename: file.filename,
      contentType: file.contentType,
    },
  };
}

/** Upload an unencrypted image (emoji, avatar); returns its attachment ID. */
export async function uploadPlainImage(
  config: SeedConfig,
  user: SeededUser,
  purpose: UploadPurpose,
  filename: string,
  png: Uint8Array,
): Promise<string> {
  const media = createMediaClient(config, user.accessToken);
  const created = await media.createUpload({
    filename,
    contentType: 'image/png',
    sizeBytes: BigInt(png.length),
    purpose,
  });
  await put(created.uploadUrl, 'image/png', png);
  const done = await media.completeUpload({ uploadId: created.uploadId });
  return done.attachmentId;
}

// --- Deleting objects (reset) -----------------------------------------------

const sha256 = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const hmac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest();

/** Path-style URI encoding of an object key, per segment (SigV4 rules). */
function encodeKey(key: string): string {
  return key
    .split('/')
    .map((seg) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('/');
}

/**
 * Delete one object from the dev stack's S3 store (SeaweedFS), signed with
 * AWS Signature V4. A missing object is not an error.
 */
export async function deleteS3Object(config: SeedConfig, key: string): Promise<void> {
  const { endpoint, bucket, accessKey, secretKey, region } = config.s3;
  const url = new URL(`${endpoint.replace(/\/$/, '')}/${bucket}/${encodeKey(key)}`);
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256('');
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['DELETE', url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, day), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`S3 DELETE ${key}: ${res.status} ${await res.text()}`);
  }
}
