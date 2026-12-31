import { createClient } from '@connectrpc/connect';
import { MediaService, UploadPurpose } from '@meza/gen/meza/v1/media_pb.ts';
import {
  encryptFile,
  generateFileKey,
  wrapFileKey,
} from '../crypto/file-encryption.ts';
import {
  generateImageThumbnail,
  generateVideoThumbnail,
} from '../crypto/thumbnails.ts';
import { isAnimatedImageBytes } from '../utils/animated-image.ts';
import { originMediaQuery } from '../utils/media-url.ts';
import { getBaseUrl, isCapacitor } from '../utils/platform.ts';
import { transport } from './client.ts';
import {
  abortError,
  enqueueMedia,
  type MediaTaskOptions,
} from './media-queue.ts';

/** signal.throwIfAborted(), which Safari only has from 15.4. */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * In Capacitor DEV mode, the phone can't reach the S3 host (localhost:9000)
 * directly. Strip the origin so requests route through the Vite HTTPS proxy.
 *
 * In production Capacitor, use the full S3 URL — there's no proxy, and the
 * relative path would resolve to https://localhost (the WKWebView origin)
 * which serves the SPA shell instead of S3 content. S3 CORS must allow
 * the Capacitor origin (https://localhost) for this to work.
 */
function normalizePresignedUrl(url: string): string {
  if (!isCapacitor() || !import.meta.env.DEV) return url;
  try {
    const u = new URL(url);
    if (u.pathname.startsWith('/meza-media/')) {
      return `${u.pathname}${u.search}`;
    }
  } catch {
    // not a full URL, return as-is
  }
  return url;
}

const mediaClient = createClient(MediaService, transport);

export async function createUpload(
  filename: string,
  contentType: string,
  sizeBytes: number,
  purpose: UploadPurpose,
  originalContentType?: string,
  signal?: AbortSignal,
): Promise<{
  uploadId: string;
  uploadUrl: string;
  thumbnailUploadUrl: string;
}> {
  const res = await mediaClient.createUpload(
    {
      filename,
      contentType,
      sizeBytes: BigInt(sizeBytes),
      purpose,
      originalContentType: originalContentType ?? '',
    },
    { signal },
  );
  return {
    uploadId: res.uploadId,
    uploadUrl: normalizePresignedUrl(res.uploadUrl),
    thumbnailUploadUrl: normalizePresignedUrl(res.thumbnailUploadUrl),
  };
}

export async function completeUpload(
  uploadId: string,
  opts?: {
    width?: number;
    height?: number;
    encryptedKey?: Uint8Array;
    isSpoiler?: boolean;
    signal?: AbortSignal;
  },
): Promise<{
  attachmentId: string;
  url: string;
  hasThumbnail: boolean;
  width: number;
  height: number;
  microThumbnail: Uint8Array;
}> {
  const res = await mediaClient.completeUpload(
    {
      uploadId,
      width: opts?.width ?? 0,
      height: opts?.height ?? 0,
      encryptedKey: opts?.encryptedKey ?? new Uint8Array(),
      isSpoiler: opts?.isSpoiler ?? false,
    },
    { signal: opts?.signal },
  );
  return {
    attachmentId: res.attachmentId,
    url: res.url,
    hasThumbnail: res.hasThumbnail,
    width: res.width,
    height: res.height,
    microThumbnail: res.microThumbnail,
  };
}

/**
 * How long a download URL is reused. The server hands out attachment URLs
 * valid for 10 minutes and reuses each for at most half of that, so one is
 * valid for at least 5 minutes after it reaches us. Reusing the same URL is
 * what lets the browser serve the (encrypted) object from its HTTP cache.
 */
const DOWNLOAD_URL_MAX_AGE_MS = 4 * 60_000;
const downloadURLs = new Map<string, { url: string; at: number }>();

const mediaKey = (attachmentId: string, thumbnail: boolean) =>
  `${attachmentId}:${thumbnail ? 'thumb' : 'full'}`;

/** Forget remembered download URLs (session teardown, tests). */
export function clearDownloadURLs(): void {
  downloadURLs.clear();
}

export async function getDownloadURL(
  attachmentId: string,
  thumbnail = false,
  signal?: AbortSignal,
): Promise<string> {
  const key = mediaKey(attachmentId, thumbnail);
  const known = downloadURLs.get(key);
  if (known && Date.now() - known.at < DOWNLOAD_URL_MAX_AGE_MS) {
    return known.url;
  }
  const res = await mediaClient.getDownloadURL(
    { attachmentId, thumbnail },
    { signal },
  );
  const url = normalizePresignedUrl(res.url);
  downloadURLs.set(key, { url, at: Date.now() });
  return url;
}

/**
 * Fetch encrypted media bytes from the server.
 * Downloads via presigned URL and returns the raw encrypted bytes.
 *
 * Requests are queued through a shared concurrency limit to avoid
 * overwhelming the server rate limit when many thumbnails load at once.
 * `opts.priority` orders waiting requests (default: user, first); aborting
 * `opts.signal` drops a waiting request, or cancels one in flight.
 */
export async function fetchEncryptedMedia(
  attachmentId: string,
  thumbnail = false,
  opts: MediaTaskOptions = {},
): Promise<Uint8Array> {
  const { signal } = opts;
  const key = mediaKey(attachmentId, thumbnail);
  const queueOpts = { ...opts, key };
  return enqueueMedia(async () => {
    let url = await getDownloadURL(attachmentId, thumbnail, signal);
    let response = await fetch(url, { signal });
    if (response.status === 403) {
      // A remembered URL can be refused (expired, or signed by a server
      // that has since rotated keys): ask for a new one, once.
      downloadURLs.delete(key);
      url = await getDownloadURL(attachmentId, thumbnail, signal);
      response = await fetch(url, { signal });
    }
    if (!response.ok) {
      throw new Error(`Failed to fetch media: ${response.status}`);
    }
    const ct = response.headers.get('content-type') ?? '';
    if (ct.startsWith('text/html') || ct.startsWith('application/xml')) {
      throw new Error(
        `Unexpected content-type "${ct}" for ${attachmentId} (URL: ${url})`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }, queueOpts);
}

/**
 * Raise a fetchEncryptedMedia request that is still waiting to `priority`.
 * Does nothing once it has started, or if it is already as urgent.
 */
export function raiseMediaPriority(
  attachmentId: string,
  thumbnail: boolean,
  priority: number,
): void {
  enqueueMedia.raise(mediaKey(attachmentId, thumbnail), priority);
}

/**
 * High-level helper that orchestrates the full upload flow:
 * 1. CreateUpload -> get presigned URL
 * 2. PUT file to presigned URL (via XHR for progress tracking)
 * 3. CompleteUpload -> get attachment ID + URLs
 */
export async function uploadFile(
  file: File,
  purpose: UploadPurpose,
  onProgress?: (percent: number) => void,
): Promise<{
  attachmentId: string;
  url: string;
  hasThumbnail: boolean;
  width: number;
  height: number;
  microThumbnail: Uint8Array;
}> {
  const { uploadId, uploadUrl } = await createUpload(
    file.name,
    file.type,
    file.size,
    purpose,
  );

  await putFile(uploadUrl, file.type, file, onProgress);

  return completeUpload(uploadId);
}

export interface EncryptedUploadResult {
  attachmentId: string;
  width: number;
  height: number;
  microThumbnail: Uint8Array;
  filename: string;
  contentType: string;
  sizeBytes: number;
  /**
   * Images the browser can show: whether it has more than one frame (GIF,
   * APNG, WebP). Undefined for anything else.
   */
  animated?: boolean;
}

/**
 * Encrypt and upload a file for a chat attachment.
 *
 * 1. Generate per-file AES-256-GCM key
 * 2. Generate thumbnail + micro-thumbnail (images/videos)
 * 3. Encrypt file + thumbnail with the file key
 * 4. Wrap file key with channel key
 * 5. CreateUpload (application/octet-stream + original_content_type)
 * 6. PUT encrypted file + thumbnail to presigned URLs
 * 7. CompleteUpload with dimensions + wrapped key
 */
export async function uploadEncryptedFile(
  file: File,
  channelId: string,
  onProgress?: (percent: number) => void,
  isSpoiler?: boolean,
  /** Cancels the upload, wherever it has got to, until it completes. */
  signal?: AbortSignal,
): Promise<EncryptedUploadResult> {
  throwIfAborted(signal);
  // 1. Read file bytes
  const fileBytes = new Uint8Array(await file.arrayBuffer());

  // 2. Generate per-file key
  const fileKey = generateFileKey();

  // 3. Generate thumbnails based on content type
  let thumbBlob: Blob | null = null;
  let microBlob: Blob | null = null;
  let width = 0;
  let height = 0;
  let contentType = file.type;
  let animated: boolean | undefined;

  if (file.type.startsWith('image/')) {
    // An image the browser can't decode (HEIC, say) still uploads, labelled
    // as a plain file so it shows as a download rather than an empty image.
    const result = await generateImageThumbnail(file).catch((err) => {
      console.warn('[media] no thumbnail for', file.name, err);
      return null;
    });
    if (result) {
      thumbBlob = result.thumb;
      microBlob = result.micro;
      width = result.width;
      height = result.height;
      // The whole file, read for upload anyway: a GIF's second frame comes
      // after all of the first frame's data.
      animated = isAnimatedImageBytes(fileBytes, file.type);
    } else {
      contentType = 'application/octet-stream';
    }
  } else if (file.type.startsWith('video/')) {
    const result = await generateVideoThumbnail(file);
    if (result) {
      thumbBlob = result.thumb;
      microBlob = result.micro;
      width = result.width;
      height = result.height;
    }
  }

  throwIfAborted(signal);

  // 4. Encrypt file
  const encryptedFile = await encryptFile(fileKey, fileBytes);

  // 5. Encrypt thumbnail (if exists)
  let encryptedThumb: Uint8Array | null = null;
  if (thumbBlob) {
    const thumbBytes = new Uint8Array(await thumbBlob.arrayBuffer());
    encryptedThumb = await encryptFile(fileKey, thumbBytes);
  }

  throwIfAborted(signal);

  // 6. Wrap file key with channel key (returns version-prefixed envelope)
  const encryptedKey = await wrapFileKey(channelId, fileKey);

  // 7. CreateUpload
  const { uploadId, uploadUrl, thumbnailUploadUrl } = await createUpload(
    file.name,
    'application/octet-stream',
    encryptedFile.length,
    UploadPurpose.CHAT_ATTACHMENT,
    contentType,
    signal,
  );

  // 8. Upload encrypted file + thumbnail in parallel
  const uploads: Promise<void>[] = [
    putFile(
      uploadUrl,
      'application/octet-stream',
      encryptedFile,
      onProgress,
      signal,
    ),
  ];
  if (encryptedThumb && thumbnailUploadUrl) {
    uploads.push(
      putFile(
        thumbnailUploadUrl,
        'application/octet-stream',
        encryptedThumb,
        undefined,
        signal,
      ),
    );
  }
  await Promise.all(uploads);

  // 9. CompleteUpload with dimensions + encrypted key envelope
  const result = await completeUpload(uploadId, {
    width,
    height,
    encryptedKey,
    isSpoiler,
    signal,
  });

  // 10. Read micro-thumbnail bytes for message JSON
  const microBytes = microBlob
    ? new Uint8Array(await microBlob.arrayBuffer())
    : new Uint8Array();

  return {
    attachmentId: result.attachmentId,
    width,
    height,
    microThumbnail: microBytes,
    filename: file.name,
    contentType,
    sizeBytes: file.size,
    animated,
  };
}

/**
 * PUT data to a presigned URL via XHR (supports progress tracking).
 */
function putFile(
  url: string,
  contentType: string,
  data: File | Uint8Array,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // A throw here rejects the promise.
    throwIfAborted(signal);
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal?.addEventListener('abort', abort, { once: true });
    // Fires after load, error and abort alike.
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.round((e.loaded / e.total) * 100));
      }
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`Upload failed: ${xhr.status}`));
    xhr.onerror = () => reject(new Error('Upload failed'));
    xhr.onabort = () =>
      reject(signal ? abortError(signal) : new Error('Upload aborted'));
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', contentType);
    // XHR.send accepts File natively but not Uint8Array — use ArrayBuffer
    if (data instanceof Uint8Array) {
      xhr.send(
        data.buffer.slice(
          data.byteOffset,
          data.byteOffset + data.byteLength,
        ) as ArrayBuffer,
      );
    } else {
      xhr.send(data);
    }
  });
}

/**
 * Returns a media URL that 302-redirects to a presigned S3 URL.
 * Includes the media token as a query parameter so browser-initiated
 * requests (<img src>, <video><source src>) pass authentication.
 */
export function getMediaURL(attachmentId: string, thumbnail = false): string {
  const prefix = getBaseUrl();
  const mediaPath = `/media/${attachmentId}`;
  const fullPath = thumbnail ? `${mediaPath}/thumb` : mediaPath;
  return `${prefix}${fullPath}${originMediaQuery()}`;
}

/**
 * URL of a GitHub user's avatar, served by Meza's media service (which
 * fetches and caches it), so readers never load it from GitHub. Returns
 * undefined unless the ID is a positive decimal integer.
 */
export function getGitHubAvatarURL(githubUserId: unknown): string | undefined {
  const id =
    typeof githubUserId === 'number' && Number.isSafeInteger(githubUserId)
      ? String(githubUserId)
      : typeof githubUserId === 'string'
        ? githubUserId
        : '';
  if (!/^[1-9][0-9]{0,11}$/.test(id)) return undefined;
  return `${getBaseUrl()}/media/ext/github-avatar/${id}${originMediaQuery()}`;
}

/** "/media/ext/image/{signature}/{url}", both base64url. */
const EXTERNAL_IMAGE_PATH = /^\/media\/ext\/image\/[\w-]{43}\/[\w-]{1,2731}$/;

/**
 * URL of an image that came with a webhook message: one uploaded to Meza, or
 * an outside image that Meza's media service fetches and caches. Returns
 * undefined for anything else, above all an image's own URL, which readers
 * must never load: that tells its host who reads the channel, and when.
 */
export function getWebhookImageURL(path: unknown): string | undefined {
  if (typeof path !== 'string') return undefined;
  const uploaded = path.match(/^\/media\/([0-9A-Za-z]{1,64})$/);
  if (uploaded) return getMediaURL(uploaded[1], true);
  if (!EXTERNAL_IMAGE_PATH.test(path)) return undefined;
  return `${getBaseUrl()}${path}${originMediaQuery()}`;
}

/**
 * Resolve a server/user icon URL.
 *
 * Icon URLs stored on Server objects may look like `/media/<attachmentId>`.
 * This helper detects that pattern and converts it to a full media URL via
 * {@link getMediaURL}; all other URLs are returned as-is.
 */
/** A stored `/media/<id>` URL as one to load: the thumbnail, or the full image. */
export function resolveIconUrl(url: string, thumbnail = true): string {
  const match = url.match(/^\/media\/([^/?]+)/);
  return match ? getMediaURL(match[1], thumbnail) : url;
}

export { UploadPurpose };
