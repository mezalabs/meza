import {
  describeSpaceError,
  disableSpace,
  enableSpace,
  refreshSpace,
  useSpaceStore,
} from '@meza/core';
import { useEffect, useState } from 'react';
import { openSpacePane } from '../../stores/tiling.ts';
import { SettingsPage } from '../settings/SettingsPrimitives.tsx';

/**
 * Turn a channel's Space on or off. Enabling captures files posted from
 * now on; nothing earlier is imported. Disabling hides the Space and stops
 * capture but keeps every folder and filed file.
 */
export function SpaceSettingsSection({ channelId }: { channelId: string }) {
  const view = useSpaceStore((s) => s.byChannel[channelId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    refreshSpace(channelId).catch(() => {});
  }, [channelId]);

  const enabled = !!view?.space?.enabled;
  const everEnabled = !!view?.space;
  const canEnable = view?.capabilities?.canEnable ?? true;

  async function toggle(next: boolean) {
    setBusy(true);
    setError('');
    try {
      if (next) await enableSpace(channelId);
      else await disableSpace(channelId);
      setConfirming(false);
    } catch (err) {
      setError(describeSpaceError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsPage
      title="Space"
      description="A shared file library for this channel: files posted here can be kept and sorted into folders."
    >
      <div className="rounded-lg border border-border p-4">
        <div className="flex items-start gap-3">
          <div className="flex-1">
            <h3 className="text-sm font-medium text-text">
              {enabled ? 'Space is on' : 'Space is off'}
            </h3>
            <p className="mt-1 text-xs text-text-muted">
              A Space keeps this channel's files in folders. Files posted after
              it is turned on appear in <strong>/uploads</strong>. Members with{' '}
              <strong>Manage Space</strong> can file them into folders, where
              they stay even if the message is deleted.
            </p>
          </div>
          {enabled ? (
            <button
              type="button"
              disabled={busy || !canEnable}
              onClick={() => toggle(false)}
              className="rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text hover:bg-bg-elevated disabled:opacity-50"
            >
              Turn off
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || !canEnable}
              onClick={() => setConfirming(true)}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-black hover:bg-accent-hover disabled:opacity-50"
            >
              Turn on
            </button>
          )}
        </div>

        {confirming && !enabled && (
          <section
            className="mt-4 space-y-3 rounded-md bg-bg-surface p-3"
            aria-label="Turn on Space"
          >
            <ul className="list-disc space-y-1 pl-4 text-xs text-text-muted">
              <li>
                File contents stay end-to-end encrypted.{' '}
                <strong>
                  File names, folder names and the folder structure are visible
                  to the server.
                </strong>
              </li>
              <li>Only files posted from now on are captured.</li>
              <li>
                Filed files outlive the message they were posted in. Deleting
                such a message leaves the filed copy in the Space.
              </li>
            </ul>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirming(false)}
                className="rounded-md px-3 py-1.5 text-sm text-text-muted hover:text-text"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => toggle(true)}
                className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-black hover:bg-accent-hover disabled:opacity-50"
              >
                {everEnabled ? 'Turn back on' : 'Turn on Space'}
              </button>
            </div>
          </section>
        )}

        {!enabled && everEnabled && !confirming && (
          <p className="mt-3 text-xs text-text-subtle">
            The Space is hidden and not capturing new files. Its folders and
            filed files are kept and return when it is turned back on.
          </p>
        )}

        {enabled && (
          <button
            type="button"
            className="mt-3 text-xs text-accent hover:underline"
            onClick={() => openSpacePane(channelId)}
          >
            Open Space
          </button>
        )}

        {error && (
          <p className="mt-3 text-xs text-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </SettingsPage>
  );
}
