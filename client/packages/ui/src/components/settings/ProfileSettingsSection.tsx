import {
  PLATFORM_LABELS,
  type StoredUserConnection,
  UploadPurpose,
  updateProfile,
  useAuthStore,
} from '@meza/core';
import { PlusIcon, TrashIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useImageCropUpload } from '../../hooks/useImageCropUpload.ts';
import { ACCEPTED_IMAGE_TYPES } from '../../utils/image-utils.ts';
import { ProfileBanner, ProfileCardBody } from '../profile/ProfileCard.tsx';
import {
  type DraftErrors,
  draftChanges,
  draftFromProfile,
  PROFILE_LIMITS,
  type ProfileDraft,
  previewProfile,
  utf8Length,
  validateDraft,
} from '../profile/profileModel.ts';
import { Avatar } from '../shared/Avatar.tsx';
import { ImageCropper } from '../shared/ImageCropper.tsx';
import {
  buttonStyles,
  inputClass,
  SettingsGroup,
  SettingsPage,
  useSettingsStatus,
  useUnsavedChanges,
} from './SettingsPrimitives.tsx';
import { useSettingsNavigate } from './SettingsShell.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

const IMAGE_TYPES = [...ACCEPTED_IMAGE_TYPES].join(',');

const VISIBILITY_LABELS: Record<string, string> = {
  everyone: 'everyone',
  server_co_members: 'friends and people in your servers',
  friends: 'friends only',
  nobody: 'nobody',
};

/**
 * Settings → Profile: what others see of you, edited beside a live preview
 * of the card. Nothing, images included, is saved until Save.
 */
export function ProfileSettingsSection() {
  const user = useAuthStore((s) => s.user);
  const navigate = useSettingsNavigate();
  const status = useSettingsStatus();
  const [draft, setDraft] = useState<ProfileDraft | null>(
    user ? draftFromProfile(user) : null,
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Follow an edit saved on another device, unless this one has its own.
  const baseline = useRef(user ? draftFromProfile(user) : null);
  useEffect(() => {
    if (!user) return;
    const next = draftFromProfile(user);
    setDraft((d) =>
      !d ||
      !baseline.current ||
      JSON.stringify(d) === JSON.stringify(baseline.current)
        ? next
        : d,
    );
    baseline.current = next;
  }, [user]);

  const set = <K extends keyof ProfileDraft>(key: K, value: ProfileDraft[K]) =>
    setDraft((d) => (d ? { ...d, [key]: value } : d));

  const avatarUpload = useImageCropUpload({
    purpose: UploadPurpose.PROFILE_AVATAR,
    aspectRatio: 1,
    cropShape: 'round',
    onUploadComplete: (url) => set('avatarUrl', url),
  });
  const bannerUpload = useImageCropUpload({
    purpose: UploadPurpose.PROFILE_BANNER,
    aspectRatio: 3,
    cropShape: 'rect',
    onUploadComplete: (url) => set('bannerUrl', url),
  });
  const uploading =
    avatarUpload.state !== 'idle' || bannerUpload.state !== 'idle';

  const errors: DraftErrors = useMemo(
    () => (draft ? validateDraft(draft) : {}),
    [draft],
  );
  const changes = user && draft ? draftChanges(user, draft) : null;
  const valid = Object.keys(errors).length === 0;

  async function save() {
    if (!changes || !valid || saving || uploading) return;
    setSaving(true);
    setSaveError(null);
    try {
      await updateProfile(changes);
      const saved = useAuthStore.getState().user;
      if (saved) {
        baseline.current = draftFromProfile(saved);
        setDraft(draftFromProfile(saved));
      }
      status.saved();
    } catch (err) {
      setSaveError(
        settingsErrorMessage(err, 'Couldn’t save your profile. Try again.'),
      );
    } finally {
      setSaving(false);
    }
  }

  useUnsavedChanges({
    dirty: !!changes,
    saving: saving || uploading,
    canSave: valid && !uploading,
    error: saveError,
    onSave: () => void save(),
    onReset: () => {
      if (user) setDraft(draftFromProfile(user));
      setSaveError(null);
    },
  });

  if (!user || !draft) return null;
  const preview = previewProfile(user, draft);
  const uploadError = avatarUpload.error || bannerUpload.error;
  const uploadProgress =
    avatarUpload.uploadProgress ?? bannerUpload.uploadProgress;

  return (
    <SettingsPage
      title="Profile"
      wide
      description={
        <>
          How you appear to others. Your profile is visible to{' '}
          {VISIBILITY_LABELS[user.profilePrivacy] ?? 'everyone'};{' '}
          <button
            type="button"
            className="text-accent hover:underline"
            onClick={() => navigate('privacy')}
          >
            change who can see it
          </button>
          . Profiles aren’t end-to-end encrypted.
        </>
      }
    >
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-8 max-lg:order-2">
          <SettingsGroup title="Pictures">
            <div className="flex flex-wrap items-center gap-4">
              <Avatar
                avatarUrl={draft.avatarUrl}
                displayName={draft.displayName || user.username}
                size="xl"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`${buttonStyles.secondary} ${buttonStyles.small}`}
                  disabled={uploading}
                  onClick={() => avatarUpload.openFileDialog()}
                >
                  {draft.avatarUrl ? 'Change avatar' : 'Upload avatar'}
                </button>
                {draft.avatarUrl && (
                  <button
                    type="button"
                    className={`${buttonStyles.dangerGhost} ${buttonStyles.small}`}
                    disabled={uploading}
                    onClick={() => set('avatarUrl', '')}
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-4">
              <ProfileBanner
                profile={draft}
                className="w-48 rounded-md border border-border"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`${buttonStyles.secondary} ${buttonStyles.small}`}
                  disabled={uploading}
                  onClick={() => bannerUpload.openFileDialog()}
                >
                  {draft.bannerUrl ? 'Change banner' : 'Upload banner'}
                </button>
                {draft.bannerUrl && (
                  <button
                    type="button"
                    className={`${buttonStyles.dangerGhost} ${buttonStyles.small}`}
                    disabled={uploading}
                    onClick={() => set('bannerUrl', '')}
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
            <p className="mt-2 text-xs text-text-subtle">
              Wide images (3:1) suit the banner. Without one, your colours fill
              it.
            </p>
            {uploadProgress !== null && (
              <div
                className="mt-2 h-1.5 w-full max-w-xs rounded-full bg-bg-surface"
                role="progressbar"
                aria-label="Uploading"
                aria-valuenow={uploadProgress}
              >
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            )}
            {uploadError && (
              <p className="mt-2 text-xs text-error">{uploadError}</p>
            )}
            <input
              ref={avatarUpload.fileInputRef}
              type="file"
              accept={IMAGE_TYPES}
              className="hidden"
              aria-label="Avatar image"
              data-testid="profile-avatar-input"
              onChange={avatarUpload.onFileChange}
            />
            <input
              ref={bannerUpload.fileInputRef}
              type="file"
              accept={IMAGE_TYPES}
              className="hidden"
              aria-label="Banner image"
              data-testid="profile-banner-input"
              onChange={bannerUpload.onFileChange}
            />
            {avatarUpload.cropperProps && (
              <ImageCropper
                {...avatarUpload.cropperProps}
                onOpenChange={(open) => {
                  if (!open) avatarUpload.cropperProps?.onCancel();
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
          </SettingsGroup>

          <SettingsGroup title="About you">
            <div className="space-y-5">
              <TextField
                id="profile-display-name"
                label="Display name"
                value={draft.displayName}
                onChange={(v) => set('displayName', v)}
                max={PROFILE_LIMITS.displayName}
                error={errors.displayName}
                hint={`Your username, @${user.username}, stays the same.`}
              />
              <TextField
                id="profile-pronouns"
                label="Pronouns"
                value={draft.pronouns}
                onChange={(v) => set('pronouns', v)}
                max={PROFILE_LIMITS.pronouns}
                error={errors.pronouns}
                placeholder="e.g. they/them"
              />
              <TextField
                id="profile-bio"
                label="About me"
                value={draft.bio}
                onChange={(v) => set('bio', v)}
                max={PROFILE_LIMITS.bio}
                error={errors.bio}
                multiline
                placeholder="A few words about you. Markdown works."
              />
            </div>
          </SettingsGroup>

          <SettingsGroup
            title="Colours"
            description="Shown across your banner when you have no banner image."
          >
            <div className="flex flex-wrap gap-6">
              <ColorField
                label="Primary"
                value={draft.themeColorPrimary}
                onChange={(v) => set('themeColorPrimary', v)}
              />
              <ColorField
                label="Secondary"
                value={draft.themeColorSecondary}
                onChange={(v) => set('themeColorSecondary', v)}
              />
            </div>
          </SettingsGroup>

          <SettingsGroup title="Links">
            <ConnectionsEditor
              connections={draft.connections}
              onChange={(c) => set('connections', c)}
              error={errors.connections}
            />
          </SettingsGroup>
        </div>

        <div className="max-lg:order-1">
          <div className="lg:sticky lg:top-4">
            <h3
              id="profile-preview-heading"
              className="mb-2 text-xs font-semibold uppercase tracking-wider text-text-subtle"
            >
              Preview
            </h3>
            <section
              className="overflow-hidden rounded-lg border border-border bg-bg-overlay shadow-sm"
              data-testid="profile-preview"
              aria-labelledby="profile-preview-heading"
            >
              <ProfileCardBody profile={preview} userId={user.id} />
            </section>
          </div>
        </div>
      </div>
    </SettingsPage>
  );
}

function TextField({
  id,
  label,
  value,
  onChange,
  max,
  error,
  hint,
  placeholder,
  multiline = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  max: number;
  error?: string;
  hint?: string;
  placeholder?: string;
  multiline?: boolean;
}) {
  const used = utf8Length(value.trim());
  const describedBy = `${id}-meta`;
  const common = {
    id,
    value,
    placeholder,
    'aria-invalid': !!error,
    'aria-describedby': describedBy,
    className: `${inputClass} ${error ? 'border-error' : ''}`,
  };
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium text-text">
        {label}
      </label>
      {multiline ? (
        <textarea
          {...common}
          rows={5}
          className={`${common.className} resize-y`}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input
          {...common}
          type="text"
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      <div
        id={describedBy}
        className="flex justify-between gap-4 text-xs text-text-subtle"
      >
        <span className={error ? 'text-error' : undefined}>
          {error ?? hint ?? ''}
        </span>
        {used > max * 0.8 && (
          <span
            className={`shrink-0 tabular-nums ${used > max ? 'text-error' : ''}`}
          >
            {used}/{max}
          </span>
        )}
      </div>
    </div>
  );
}

function ColorField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (hex: string) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <label className="flex items-center gap-2 text-sm text-text">
        <span
          className={`relative h-8 w-8 overflow-hidden rounded-md border ${
            value ? 'border-border' : 'border-dashed border-text-subtle'
          }`}
          style={value ? { backgroundColor: `#${value}` } : undefined}
        >
          <input
            type="color"
            aria-label={`${label} colour`}
            value={value ? `#${value}` : '#5b6ee1'}
            onChange={(e) => onChange(e.target.value.replace('#', ''))}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </span>
        {label}
      </label>
      {value ? (
        <button
          type="button"
          className="rounded p-1 text-text-subtle hover:bg-bg-surface hover:text-text"
          onClick={() => onChange('')}
          aria-label={`Clear ${label.toLowerCase()} colour`}
          title="Clear"
        >
          <XIcon size={14} aria-hidden="true" />
        </button>
      ) : (
        <span className="text-xs text-text-subtle">None</span>
      )}
    </div>
  );
}

function ConnectionsEditor({
  connections,
  onChange,
  error,
}: {
  connections: StoredUserConnection[];
  onChange: (next: StoredUserConnection[]) => void;
  error?: string;
}) {
  const update = (i: number, patch: Partial<StoredUserConnection>) =>
    onChange(connections.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="space-y-2">
      {connections.length === 0 && (
        <p className="text-sm text-text-muted">
          Link your website or other accounts.
        </p>
      )}
      {connections.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place, keyed by position
        <div key={i} className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Site"
            className={`${inputClass} w-32`}
            value={c.platform}
            onChange={(e) =>
              update(i, {
                platform: e.target.value as StoredUserConnection['platform'],
              })
            }
          >
            {Object.entries(PLATFORM_LABELS).map(([val, label]) => (
              <option key={val} value={val}>
                {label}
              </option>
            ))}
          </select>
          <input
            type="url"
            aria-label="Address"
            placeholder="https://"
            className={`${inputClass} min-w-40 flex-1`}
            value={c.url}
            onChange={(e) => update(i, { url: e.target.value })}
          />
          <input
            type="text"
            aria-label="Label"
            placeholder="Label (optional)"
            className={`${inputClass} w-36`}
            value={c.label}
            onChange={(e) => update(i, { label: e.target.value })}
          />
          <button
            type="button"
            className="rounded p-1.5 text-text-subtle hover:bg-bg-surface hover:text-error"
            onClick={() => onChange(connections.filter((_, j) => j !== i))}
            aria-label="Remove link"
          >
            <TrashIcon size={16} aria-hidden="true" />
          </button>
        </div>
      ))}
      {error && <p className="text-xs text-error">{error}</p>}
      {connections.length < PROFILE_LIMITS.connections && (
        <button
          type="button"
          className={`${buttonStyles.ghost} ${buttonStyles.small}`}
          onClick={() =>
            onChange([
              ...connections,
              { platform: 'website', url: '', label: '' },
            ])
          }
        >
          <PlusIcon size={14} aria-hidden="true" />
          Add link
        </button>
      )}
    </div>
  );
}
