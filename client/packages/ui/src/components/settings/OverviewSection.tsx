import {
  resolveIconUrl,
  UploadPurpose,
  updateServer,
  useServerStore,
} from '@meza/core';
import { useState } from 'react';
import { useImageCropUpload } from '../../hooks/useImageCropUpload.ts';
import { ACCEPTED_IMAGE_TYPES } from '../../utils/image-utils.ts';
import { ImageCropper } from '../shared/ImageCropper.tsx';
import {
  buttonStyles,
  CharCounter,
  ConfirmDialog,
  SettingsGroup,
  SettingsPage,
  useUnsavedChanges,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

const NAME_MAX = 100;
const IMAGE_TYPES = [...ACCEPTED_IMAGE_TYPES].join(',');

interface OverviewSectionProps {
  serverId: string;
}

export function OverviewSection({ serverId }: OverviewSectionProps) {
  const server = useServerStore((s) => s.servers[serverId]);
  const [name, setName] = useState(server?.name ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<'icon' | 'banner' | null>(null);

  const trimmed = name.trim();
  const isDirty = trimmed !== (server?.name ?? '');

  const iconUpload = useImageCropUpload({
    purpose: UploadPurpose.SERVER_ICON,
    aspectRatio: 1,
    cropShape: 'rect',
    onUploadComplete: async (url) => {
      setImageError(null);
      try {
        await updateServer(serverId, { iconUrl: url });
      } catch (err) {
        setImageError(
          settingsErrorMessage(err, 'Couldn’t update the icon. Try again.'),
        );
      }
    },
  });

  const bannerUpload = useImageCropUpload({
    purpose: UploadPurpose.SERVER_BANNER,
    aspectRatio: 16 / 9,
    cropShape: 'rect',
    onUploadComplete: async (url) => {
      setImageError(null);
      try {
        await updateServer(serverId, { bannerUrl: url });
      } catch (err) {
        setImageError(
          settingsErrorMessage(err, 'Couldn’t update the banner. Try again.'),
        );
      }
    },
  });

  async function handleSave() {
    if (saving || !isDirty || !trimmed) return;
    setSaving(true);
    setError(null);
    try {
      await updateServer(serverId, { name: trimmed });
    } catch (err) {
      setError(
        settingsErrorMessage(err, 'Couldn’t save the server name. Try again.'),
      );
    } finally {
      setSaving(false);
    }
  }

  useUnsavedChanges({
    dirty: isDirty,
    saving,
    canSave: trimmed.length > 0,
    error,
    onSave: handleSave,
    onReset: () => {
      setName(server?.name ?? '');
      setError(null);
    },
  });

  if (!server) return null;

  const iconSrc = server.iconUrl ? resolveIconUrl(server.iconUrl) : undefined;
  const bannerSrc = server.bannerUrl
    ? resolveIconUrl(server.bannerUrl)
    : undefined;
  const uploadError = imageError || iconUpload.error || bannerUpload.error;

  return (
    <SettingsPage
      title="Overview"
      description="Your server’s name and images, as members see them."
    >
      <SettingsGroup title="Server name">
        <div className="space-y-1">
          <label htmlFor="server-overview-name" className="sr-only">
            Server Name
          </label>
          <input
            id="server-overview-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={NAME_MAX}
            aria-invalid={trimmed.length === 0}
            className="w-full max-w-md rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
          />
          {trimmed.length === 0 ? (
            <p className="text-xs text-error">The server needs a name.</p>
          ) : (
            <CharCounter length={trimmed.length} max={NAME_MAX} />
          )}
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Icon"
        description="Shown in the server list. Square images work best."
      >
        <div className="flex items-center gap-4">
          <div className="relative flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-[10px] bg-bg-surface">
            {iconSrc ? (
              <img
                src={iconSrc}
                alt="Server icon"
                className="h-full w-full object-cover"
              />
            ) : (
              <span className="text-2xl font-semibold text-text-muted">
                {server.name.charAt(0).toUpperCase()}
              </span>
            )}
            {iconUpload.uploadProgress !== null && (
              <div className="absolute inset-0 flex items-center justify-center bg-bg-base/80">
                <span className="text-xs text-text-muted">
                  {iconUpload.uploadProgress}%
                </span>
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => iconUpload.openFileDialog()}
              disabled={iconUpload.state !== 'idle'}
              className={`${buttonStyles.secondary} ${buttonStyles.small}`}
            >
              {iconSrc ? 'Change Icon' : 'Upload Icon'}
            </button>
            {iconSrc && (
              <button
                type="button"
                onClick={() => setRemoving('icon')}
                className={`${buttonStyles.dangerGhost} ${buttonStyles.small}`}
              >
                Remove
              </button>
            )}
          </div>
          <input
            ref={iconUpload.fileInputRef}
            type="file"
            accept={IMAGE_TYPES}
            className="hidden"
            onChange={iconUpload.onFileChange}
          />
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Banner"
        description="Shown at the top of the channel list. Wide (16:9) images work best."
      >
        <div className="max-w-sm space-y-2">
          <div className="relative overflow-hidden rounded-lg bg-bg-surface">
            {bannerSrc ? (
              <img
                src={bannerSrc}
                alt="Server banner"
                className="aspect-video w-full object-cover"
              />
            ) : (
              <div className="flex aspect-video w-full items-center justify-center rounded-lg border-2 border-dashed border-border">
                <span className="text-sm text-text-muted">No banner</span>
              </div>
            )}
            {bannerUpload.uploadProgress !== null && (
              <div className="absolute inset-0 flex items-center justify-center bg-bg-base/80">
                <span className="text-sm text-text-muted">
                  {bannerUpload.uploadProgress}%
                </span>
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => bannerUpload.openFileDialog()}
              disabled={bannerUpload.state !== 'idle'}
              className={`${buttonStyles.secondary} ${buttonStyles.small}`}
            >
              {bannerSrc ? 'Change Banner' : 'Upload Banner'}
            </button>
            {bannerSrc && (
              <button
                type="button"
                onClick={() => setRemoving('banner')}
                className={`${buttonStyles.dangerGhost} ${buttonStyles.small}`}
              >
                Remove
              </button>
            )}
          </div>
          <input
            ref={bannerUpload.fileInputRef}
            type="file"
            accept={IMAGE_TYPES}
            className="hidden"
            onChange={bannerUpload.onFileChange}
          />
        </div>
      </SettingsGroup>

      {uploadError && (
        <p className="text-sm text-error" role="alert">
          {uploadError}
        </p>
      )}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title={removing === 'icon' ? 'Remove server icon?' : 'Remove banner?'}
        description={
          removing === 'icon'
            ? 'The server will show its first letter instead. You can upload a new icon at any time.'
            : 'The channel list will show no banner. You can upload a new one at any time.'
        }
        errorFallback="Couldn’t remove it. Try again."
        confirmLabel="Remove"
        onConfirm={async () => {
          await updateServer(
            serverId,
            removing === 'icon' ? { iconUrl: '' } : { bannerUrl: '' },
          );
        }}
      />

      {iconUpload.cropperProps && (
        <ImageCropper
          {...iconUpload.cropperProps}
          onOpenChange={(open) => {
            if (!open) iconUpload.cropperProps?.onCancel();
          }}
        />
      )}
      {bannerUpload.cropperProps && (
        <ImageCropper
          {...bannerUpload.cropperProps}
          onOpenChange={(open) => {
            if (!open) bannerUpload.cropperProps?.onCancel();
          }}
        />
      )}
    </SettingsPage>
  );
}
