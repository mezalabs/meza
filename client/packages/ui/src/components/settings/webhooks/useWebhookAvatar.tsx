import { UploadPurpose } from '@meza/core';
import { useImageCropUpload } from '../../../hooks/useImageCropUpload.ts';
import { ImageCropper } from '../../shared/ImageCropper.tsx';
import { AvatarButton } from './atoms.tsx';
import type { Source } from './describe.ts';

/**
 * Picks, crops and uploads a webhook avatar, then hands its /media/{id} path
 * to onUploaded.
 */
export function useWebhookAvatar(
  onUploaded: (url: string) => void | Promise<void>,
) {
  const upload = useImageCropUpload({
    purpose: UploadPurpose.PROFILE_AVATAR,
    aspectRatio: 1,
    cropShape: 'round',
    onUploadComplete: onUploaded,
  });
  return { ...upload, busy: upload.state !== 'idle' && !upload.cropperProps };
}

export function AvatarPicker({
  avatar,
  source,
  avatarUrl,
  size,
}: {
  avatar: ReturnType<typeof useWebhookAvatar>;
  source: Source;
  avatarUrl?: string;
  size: number;
}) {
  return (
    <>
      <AvatarButton
        source={source}
        avatarUrl={avatarUrl}
        size={size}
        busy={avatar.busy}
        progress={avatar.uploadProgress}
        onClick={avatar.openFileDialog}
      />
      <input
        ref={avatar.fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/gif,image/webp"
        className="hidden"
        onChange={avatar.onFileChange}
        data-testid="webhook-avatar-input"
      />
      {avatar.cropperProps && (
        <ImageCropper
          {...avatar.cropperProps}
          onOpenChange={(open) => {
            if (!open) avatar.cropperProps?.onCancel();
          }}
        />
      )}
    </>
  );
}
