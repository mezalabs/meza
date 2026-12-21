import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { UploadPurpose } from '../../../../client/gen/meza/v1/media_pb.ts';
import type { SeedConfig } from '../lib/config.ts';
import { log, logIndent } from '../lib/log.ts';
import { createAuthClient, createMediaClient } from '../lib/rpc.ts';
import type { SeededUser } from './users.ts';

/**
 * Give users their profile pictures, uploaded the way the app does it:
 * CreateUpload, PUT to the presigned URL, CompleteUpload, then
 * UpdateProfile with /media/<attachment id>, as the app does.
 */
export async function seedAvatars(
  config: SeedConfig,
  users: Record<string, SeededUser>,
  avatars: Record<string, URL>,
): Promise<void> {
  log('Setting avatars...');
  for (const [name, file] of Object.entries(avatars)) {
    const user = users[name];
    const bytes = await readFile(file);
    const media = createMediaClient(config, user.accessToken);
    const { uploadId, uploadUrl } = await media.createUpload({
      filename: basename(file.pathname),
      contentType: 'image/png',
      sizeBytes: BigInt(bytes.length),
      purpose: UploadPurpose.PROFILE_AVATAR,
    });
    const put = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: bytes,
    });
    if (!put.ok) throw new Error(`Avatar upload for ${name} failed: HTTP ${put.status}`);
    const { attachmentId } = await media.completeUpload({ uploadId });
    const url = `/media/${attachmentId}`;
    await createAuthClient(config, user.accessToken).updateProfile({ avatarUrl: url });
    logIndent(`${user.username}: ${url}`);
  }
}
