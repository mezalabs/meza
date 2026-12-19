import {
  deleteSound,
  getMediaURL,
  listServerSounds,
  listUserSounds,
  updateSound,
  useAuthStore,
  useSoundStore,
} from '@meza/core';
import { useEffect, useState } from 'react';
import { SoundEditorDialog } from '../soundboard/SoundEditorDialog.tsx';
import { buttonStyles, SettingsPage } from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

const EMPTY_SOUNDS: never[] = [];
const MAX_SERVER_SOUNDS = 12;
const MAX_PERSONAL_SOUNDS = 6;
const NAME_REGEX = /^[a-zA-Z0-9 _-]{2,32}$/;

interface SoundsSectionProps {
  serverId?: string;
}

export function SoundsSection({ serverId }: SoundsSectionProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const sounds = useSoundStore((s) =>
    serverId ? (s.byServer[serverId] ?? EMPTY_SOUNDS) : s.personal,
  );
  const [adding, setAdding] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editError, setEditError] = useState('');

  const maxSounds = serverId ? MAX_SERVER_SOUNDS : MAX_PERSONAL_SOUNDS;
  const label = serverId ? 'Soundboard' : 'My Sounds';

  useEffect(() => {
    if (!isAuthenticated) return;
    if (serverId) {
      listServerSounds(serverId).catch(() => {});
    } else {
      listUserSounds().catch(() => {});
    }
  }, [serverId, isAuthenticated]);

  async function handleDelete(soundId: string) {
    setIsDeleting(true);
    setDeleteError('');
    try {
      await deleteSound(soundId);
      useSoundStore.getState().removeSound(soundId, serverId);
      setDeleteConfirmId(null);
    } catch (err) {
      setDeleteError(
        settingsErrorMessage(err, "Couldn't delete this sound. Try again."),
      );
    } finally {
      setIsDeleting(false);
    }
  }

  async function handleRename(soundId: string) {
    const trimmed = editName.trim();
    if (!NAME_REGEX.test(trimmed)) {
      setEditError(
        'Name must be 2-32 letters, numbers, spaces, underscores, or hyphens.',
      );
      return;
    }
    setEditError('');
    try {
      await updateSound(soundId, { name: trimmed });
      setEditingId(null);
    } catch (err) {
      setEditError(
        settingsErrorMessage(err, "Couldn't rename this sound. Try again."),
      );
    }
  }

  const atLimit = sounds.length >= maxSounds;

  return (
    <SettingsPage
      title={label}
      wide
      description={
        <>
          Trim any audio file to 5 seconds, then name it and give it an emoji
          and a volume.{' '}
          <span className="tabular-nums">
            {sounds.length} of {maxSounds} used.
          </span>
        </>
      }
      actions={
        <>
          <button
            type="button"
            onClick={() => setAdding(true)}
            disabled={atLimit}
            title={atLimit ? 'Delete one to add another' : undefined}
            className={buttonStyles.primary}
          >
            Add sound
          </button>
          <SoundEditorDialog
            open={adding}
            onOpenChange={setAdding}
            serverId={serverId}
            canManageServer={!!serverId}
          />
        </>
      }
    >
      <div>
        {deleteError && (
          <p role="alert" className="mb-3 text-xs text-error">
            {deleteError}
          </p>
        )}

        {sounds.length === 0 && (
          <p className="text-sm text-text-muted">
            No sounds yet. Uploaded sounds can be played in voice channels from
            the soundboard.
          </p>
        )}

        <div className="flex flex-col gap-2">
          {sounds.map((sound) => {
            const attachmentId = sound.audioUrl.replace('/media/', '');
            return (
              <div
                key={sound.id}
                className="flex items-center justify-between rounded-lg border border-border bg-bg-surface p-3"
              >
                <div className="flex items-center gap-3">
                  {/* biome-ignore lint/a11y/useMediaCaption: soundboard audio does not need captions */}
                  <audio
                    src={getMediaURL(attachmentId)}
                    preload="none"
                    controls
                    className="h-8"
                  />
                  {editingId === sound.id ? (
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={editName}
                        aria-label="New name"
                        // biome-ignore lint/a11y/noAutofocus: focus the field the user just opened
                        autoFocus
                        onChange={(e) => setEditName(e.target.value)}
                        className="w-40 rounded-md border border-border bg-bg-surface px-2 py-1 text-sm text-text focus:border-accent focus:outline-none"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleRename(sound.id);
                          if (e.key === 'Escape') setEditingId(null);
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => handleRename(sound.id)}
                        className="rounded-md bg-accent px-2 py-1 text-xs font-medium text-black hover:bg-accent/80"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="rounded-md px-2 py-1 text-xs text-text-muted hover:text-text"
                      >
                        Cancel
                      </button>
                      {editError && (
                        <span className="text-xs text-error">{editError}</span>
                      )}
                    </div>
                  ) : (
                    <span className="text-sm font-medium text-text">
                      {sound.name}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  {editingId !== sound.id && (
                    <button
                      type="button"
                      aria-label={`Rename ${sound.name}`}
                      onClick={() => {
                        setEditingId(sound.id);
                        setEditName(sound.name);
                        setEditError('');
                      }}
                      className="rounded-md px-2 py-1 text-sm text-text-muted hover:bg-bg-elevated hover:text-text"
                    >
                      Rename
                    </button>
                  )}
                  {deleteConfirmId === sound.id ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => handleDelete(sound.id)}
                        className="rounded-md bg-error px-2 py-1 text-sm font-medium text-white hover:bg-error/80 disabled:opacity-50"
                      >
                        {isDeleting ? 'Deleting…' : 'Delete'}
                      </button>
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => setDeleteConfirmId(null)}
                        className="rounded-md px-2 py-1 text-sm text-text-muted hover:text-text"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Delete ${sound.name}`}
                      onClick={() => setDeleteConfirmId(sound.id)}
                      className="rounded-md px-2 py-1 text-sm text-error hover:bg-error/10"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </SettingsPage>
  );
}
