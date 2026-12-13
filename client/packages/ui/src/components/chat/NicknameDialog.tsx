import { updateMember } from '@meza/core';
import * as Dialog from '@radix-ui/react-dialog';
import { type FormEvent, useState } from 'react';

/** Set or clear a member's server nickname; empty clears it. */
export function NicknameDialog({
  serverId,
  userId,
  displayName,
  current,
  isSelf,
  open,
  onOpenChange,
}: {
  serverId: string;
  userId: string;
  displayName: string;
  current: string;
  isSelf: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [value, setValue] = useState(current);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      await updateMember(serverId, userId, { nickname: value.trim() });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save nickname');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl bg-bg-elevated p-6 shadow-lg animate-scale-in"
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-lg font-semibold text-text">
            {isSelf ? 'Change Nickname' : `Change Nickname for ${displayName}`}
          </Dialog.Title>
          <form onSubmit={submit} className="mt-4">
            <label className="block text-xs font-medium text-text-muted">
              Nickname
              <input
                // biome-ignore lint/a11y/noAutofocus: the dialog exists to type this
                autoFocus
                value={value}
                maxLength={32}
                onChange={(e) => setValue(e.target.value)}
                placeholder={displayName}
                className="mt-1 block w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text outline-none focus:border-accent"
              />
            </label>
            <p className="mt-2 text-xs text-text-subtle">
              Leave it empty to show the account name.
            </p>
            {error && <p className="mt-3 text-xs text-error">{error}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={saving}
                  className="rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text-muted hover:bg-bg-elevated hover:text-text disabled:opacity-50"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={saving}
                className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-black hover:bg-accent-hover disabled:opacity-50"
              >
                Save
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
