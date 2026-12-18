import { useState } from 'react';
import { buttonStyles, SettingsPage } from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import { namesMatch } from './settingsForms.ts';

/**
 * A delete page that asks the user to type the name first. Used for
 * channels and categories, where a slip loses a lot.
 */
export function DeleteByNameSection({
  title,
  description,
  name,
  inputId,
  buttonLabel,
  blockedReason,
  onDelete,
  errorFallback,
}: {
  title: string;
  description: React.ReactNode;
  name: string;
  inputId: string;
  buttonLabel: string;
  /** When set, deleting isn't possible and this explains why. */
  blockedReason?: string;
  /** Resolve when deleted. A failure shows `settingsErrorMessage(err, errorFallback)`. */
  onDelete: () => Promise<void>;
  errorFallback: string;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canDelete = namesMatch(typed, name);

  async function handleDelete() {
    setBusy(true);
    setError('');
    try {
      await onDelete();
    } catch (err) {
      setError(settingsErrorMessage(err, errorFallback));
      setBusy(false);
    }
  }

  return (
    <SettingsPage title={title} description={description}>
      {blockedReason ? (
        <p className="text-sm text-text-muted">{blockedReason}</p>
      ) : (
        <form
          className="max-w-md space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (canDelete && !busy) void handleDelete();
          }}
        >
          <div className="space-y-1.5">
            <label htmlFor={inputId} className="block text-sm text-text">
              Type <strong>{name}</strong> to confirm
            </label>
            <input
              id={inputId}
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text placeholder:text-text-subtle focus:border-error focus:outline-none"
              placeholder={name}
            />
          </div>
          {error && (
            <p className="text-sm text-error" role="alert">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={!canDelete || busy}
            className={buttonStyles.danger}
          >
            {busy ? 'Deleting…' : buttonLabel}
          </button>
        </form>
      )}
    </SettingsPage>
  );
}
