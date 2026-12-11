import {
  describeSpaceError,
  describeSpaceNameProblem,
  loadSpaceFolder,
  type SpaceEntry,
  SpaceEntryKind,
  SpaceErrorReason,
  SpaceRetention,
  spaceErrorInfo,
  spaceNameKey,
  suggestFreeName,
  useSpaceStore,
  validateSpaceName,
} from '@meza/core';
import { FolderIcon } from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import { type ReactNode, useEffect, useState } from 'react';

/**
 * A bottom sheet on phones (thumb reach; Capacitor's native keyboard resize
 * keeps it above the keyboard), a centred dialog from md up.
 */
export const sheetClass =
  'fixed inset-x-0 bottom-0 z-50 max-h-[85vh] overflow-y-auto rounded-t-2xl border-t border-border bg-bg-elevated px-5 pt-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-lg animate-slide-up md:inset-x-auto md:top-1/2 md:bottom-auto md:left-1/2 md:w-full md:max-w-md md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl md:border md:p-6 md:animate-scale-in';
const contentClass = sheetClass;
const cancelClass =
  'rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text-muted hover:bg-bg-elevated hover:text-text disabled:opacity-50 pointer-coarse:px-4 pointer-coarse:py-2.5';
const primaryClass =
  'rounded-md bg-accent px-4 py-2 text-sm font-medium text-black hover:bg-accent-hover disabled:opacity-50 pointer-coarse:py-2.5';

function Shell({
  title,
  busy,
  onCancel,
  children,
}: {
  title: string;
  busy: boolean;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in md:backdrop-blur-[2px]" />
        <Dialog.Content
          className={contentClass}
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => busy && e.preventDefault()}
        >
          <Dialog.Title className="truncate text-lg font-semibold text-text">
            {title}
          </Dialog.Title>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Name a new folder or rename an entry. Validates as the server does. */
export function NameDialog({
  title,
  confirmLabel,
  initialName,
  siblingNames,
  onCancel,
  onSubmit,
}: {
  title: string;
  confirmLabel: string;
  initialName: string;
  siblingNames: string[];
  onCancel: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const problem = validateSpaceName(name);
  const taken =
    !problem &&
    spaceNameKey(name) !== spaceNameKey(initialName) &&
    siblingNames.some((n) => spaceNameKey(n) === spaceNameKey(name));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (problem) {
      setError(describeSpaceNameProblem(problem));
      return;
    }
    if (taken) {
      setError(`Something named "${name.trim()}" is already here.`);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSubmit(name);
    } catch (err) {
      setError(describeSpaceError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title={title} busy={busy} onCancel={onCancel}>
      <form onSubmit={submit} className="mt-4 flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-sm text-text-muted">
          Name
          <input
            // biome-ignore lint/a11y/noAutofocus: dialog's only field
            autoFocus
            value={name}
            maxLength={1024}
            onChange={(e) => {
              setName(e.target.value);
              setError('');
            }}
            className="rounded-md border border-border bg-bg-base px-3 py-2 text-base text-text outline-none md:text-sm transition-colors focus:border-accent/60 focus:ring-2 focus:ring-accent/15"
            aria-invalid={!!error}
          />
        </label>
        {error && <p className="text-xs text-error">{error}</p>}
        <p className="text-xs text-text-subtle">
          File and folder names in a Space are visible to the server.
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            className={cancelClass}
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button type="submit" className={primaryClass} disabled={busy}>
            {confirmLabel}
          </button>
        </div>
      </form>
    </Shell>
  );
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Shell title={title} busy={busy} onCancel={onCancel}>
      <p className="mt-3 text-sm text-text-muted">{body}</p>
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          className={cancelClass}
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
            } finally {
              setBusy(false);
            }
          }}
          className="rounded-md bg-error px-4 py-2 text-sm font-medium text-white hover:bg-error/80 disabled:opacity-50"
        >
          {confirmLabel}
        </button>
      </div>
    </Shell>
  );
}

/**
 * Pick a destination folder for "File in Space…" / "Move to…". /uploads is
 * never offered: nothing moves back into the inbox. The entry being moved
 * is hidden so a folder cannot be dropped into itself (the server also
 * rejects cycles). A name clash offers a free name instead of failing.
 */
export function FolderPickerDialog({
  channelId,
  rootId,
  inboxId,
  entry,
  onCancel,
  onMove,
}: {
  channelId: string;
  rootId: string;
  inboxId: string;
  entry: SpaceEntry;
  onCancel: () => void;
  onMove: (destId: string, newName?: string) => Promise<void>;
}) {
  const filing = entry.retention === SpaceRetention.INBOX;
  const [at, setAt] = useState(rootId);
  const [busy, setBusy] = useState(false);
  const [clash, setClash] = useState<string | null>(null);
  const [error, setError] = useState('');
  const folder = useSpaceStore((s) => s.byChannel[channelId]?.folders[at]);

  useEffect(() => {
    setClash(null);
    setError('');
    if (!folder) loadSpaceFolder(channelId, at).catch(() => {});
  }, [channelId, at, folder]);

  const choices = (folder?.entries ?? []).filter(
    (e) =>
      e.id !== entry.id &&
      e.id !== inboxId &&
      (e.kind === SpaceEntryKind.FOLDER || e.kind === SpaceEntryKind.ROOT),
  );
  const crumbs = folder?.breadcrumbs ?? [];
  const sameFolder = at === entry.parentId;

  async function move(newName?: string) {
    setBusy(true);
    setError('');
    try {
      await onMove(at, newName);
    } catch (err) {
      if (spaceErrorInfo(err).reason === SpaceErrorReason.DUPLICATE_NAME) {
        setClash(
          suggestFreeName(
            entry.name,
            (folder?.entries ?? []).map((e) => e.name),
          ),
        );
      } else {
        setError(describeSpaceError(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell
      title={filing ? `File "${entry.name}"` : `Move "${entry.name}"`}
      busy={busy}
      onCancel={onCancel}
    >
      {filing && (
        <p className="mt-2 text-xs text-text-muted">
          Filed files stay in the Space even if their message is deleted.
        </p>
      )}
      <nav
        aria-label="Destination path"
        className="mt-3 flex flex-wrap items-center gap-0.5 rounded-md border border-border bg-bg-base px-1 py-1 text-sm"
      >
        {crumbs.map((c, i) => (
          <span key={c.id} className="flex items-center gap-1">
            {i > 0 && <span className="text-text-subtle">›</span>}
            <button
              type="button"
              className={`rounded-[5px] px-1.5 py-0.5 hover:bg-bg-hover pointer-coarse:py-1.5 hover:text-text ${
                c.id === at ? 'font-medium text-text' : 'text-text-muted'
              }`}
              onClick={() => setAt(c.id)}
            >
              {c.kind === SpaceEntryKind.ROOT ? 'Space' : c.name}
            </button>
          </span>
        ))}
      </nav>
      <ul
        className="mt-2 max-h-[40vh] overflow-y-auto rounded-md md:max-h-64 border border-border bg-bg-base p-1"
        aria-label="Folders"
      >
        {choices.length === 0 && (
          <li className="px-3 py-2 text-sm text-text-subtle">
            {folder?.loading ? 'Loading…' : 'No folders here.'}
          </li>
        )}
        {choices.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              className="group flex w-full items-center gap-2.5 rounded-[5px] border border-transparent px-2.5 py-1.5 text-left text-sm pointer-coarse:py-3 text-text transition-colors hover:border-accent/25 hover:bg-accent/[0.07]"
              onClick={() => setAt(c.id)}
            >
              <FolderIcon
                size={18}
                weight="fill"
                className="text-accent-muted group-hover:text-accent"
                aria-hidden="true"
              />
              <span className="truncate">{c.name}</span>
            </button>
          </li>
        ))}
      </ul>
      {clash && (
        <p className="mt-3 text-sm text-text-muted">
          This folder already has a file named "{entry.name}". File it as "
          {clash}" instead?
        </p>
      )}
      {error && <p className="mt-3 text-xs text-error">{error}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          className={cancelClass}
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        {clash ? (
          <button
            type="button"
            className={primaryClass}
            disabled={busy}
            onClick={() => move(clash)}
          >
            Use "{clash}"
          </button>
        ) : (
          <button
            type="button"
            className={primaryClass}
            disabled={busy || sameFolder || !folder?.folder}
            onClick={() => move()}
          >
            {filing ? 'File here' : 'Move here'}
          </button>
        )}
      </div>
    </Shell>
  );
}
