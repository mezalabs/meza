import {
  isMutedAt,
  prefKey,
  useChannelGroupStore,
  useChannelStore,
  useNotificationPrefsStore,
  useServerStore,
} from '@meza/core';
import {
  BellSimpleSlashIcon,
  FolderSimpleIcon,
  HashIcon,
  XIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import { sheetClass } from '../spaces/SpaceDialogs.tsx';
import {
  formatMutedUntil,
  LevelOptions,
  levelLabel,
  MuteCard,
  SectionLabel,
  ToggleRow,
} from './NotificationControls.tsx';
import { savePref, useInheritedLevel, useNotifyUi } from './state.ts';

export function ServerNotificationsDialog() {
  const serverId = useNotifyUi((s) => s.serverDialog);
  const close = () => useNotifyUi.getState().openServerDialog(null);
  return (
    <Dialog.Root open={!!serverId} onOpenChange={(o) => !o && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in md:backdrop-blur-[2px]" />
        <Dialog.Content
          className={sheetClass.replace('md:max-w-md', 'md:max-w-lg')}
          aria-describedby={undefined}
        >
          {serverId && <Body serverId={serverId} onClose={close} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Body({
  serverId,
  onClose,
}: {
  serverId: string;
  onClose: () => void;
}) {
  const server = useServerStore((s) => s.servers[serverId]);
  const channels = useChannelStore((s) => s.byServer[serverId]) ?? [];
  const groups = useChannelGroupStore((s) => s.byServer?.[serverId]) ?? [];
  const prefs = useNotificationPrefsStore((s) => s.prefs);
  const now = Math.max(
    useNotificationPrefsStore((s) => s.now),
    Date.now(),
  );
  const own = prefs[prefKey('server', serverId)];
  const globalLevel = useInheritedLevel('server', serverId, undefined);
  const name = server?.name ?? 'this server';

  const overrides = [
    ...groups.map((g) => ({
      type: 'category' as const,
      id: g.id,
      name: g.name,
    })),
    ...channels.map((c) => ({
      type: 'channel' as const,
      id: c.id,
      name: c.name,
    })),
  ].filter((o) => {
    const p = prefs[prefKey(o.type, o.id)];
    return p?.level || isMutedAt(p, now);
  });

  return (
    <>
      <div className="mb-4 flex items-start gap-3 md:mb-5">
        <div className="min-w-0 flex-1">
          <Dialog.Title className="text-lg font-semibold text-text">
            Notifications
          </Dialog.Title>
          <p className="truncate text-sm text-text-muted">{name}</p>
        </div>
        <Dialog.Close
          className="rounded-md p-1.5 text-text-muted hover:bg-bg-surface hover:text-text"
          aria-label="Close"
        >
          <XIcon size={18} weight="bold" aria-hidden="true" />
        </Dialog.Close>
      </div>

      <MuteCard type="server" id={serverId} name={name} />

      <SectionLabel>Notify me about</SectionLabel>
      <LevelOptions
        value={own?.level || globalLevel}
        onChange={(l) => l && savePref('server', serverId, { level: l })}
      />
      <p className="px-3 pt-1.5 text-xs text-text-subtle">
        {own?.level ? (
          <>
            Your default is {levelLabel(globalLevel)}.{' '}
            <button
              type="button"
              className="text-text-muted underline underline-offset-2 hover:text-text"
              onClick={() => savePref('server', serverId, { level: '' })}
            >
              Use default
            </button>
          </>
        ) : (
          'Following your default from Settings → Notifications.'
        )}
      </p>

      <SectionLabel>Mentions</SectionLabel>
      <ToggleRow
        label="Suppress @everyone"
        hint="Treat them as ordinary messages"
        checked={!!own?.suppressEveryone}
        onToggle={() =>
          savePref('server', serverId, {
            suppressEveryone: !own?.suppressEveryone,
          })
        }
      />
      <ToggleRow
        label="Suppress all role @mentions"
        hint="Only mentions of you by name count"
        checked={!!own?.suppressRoles}
        onToggle={() =>
          savePref('server', serverId, { suppressRoles: !own?.suppressRoles })
        }
      />

      <SectionLabel>Devices</SectionLabel>
      <ToggleRow
        label="Mobile push notifications"
        hint="Off still notifies on this computer and in the browser"
        checked={own?.mobilePush ?? true}
        onToggle={() =>
          savePref('server', serverId, {
            mobilePush: !(own?.mobilePush ?? true),
          })
        }
      />

      <SectionLabel>Channel and category overrides</SectionLabel>
      {overrides.length === 0 ? (
        <p className="px-3 text-xs text-text-subtle">
          None yet. Right-click a channel or category, or press and hold it on a
          phone, to give it its own setting.
        </p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {overrides.map((o) => {
            const p = prefs[prefKey(o.type, o.id)];
            const muted = isMutedAt(p, now);
            return (
              <li
                key={o.id}
                className="flex items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-bg-surface"
              >
                <span className="text-text-subtle">
                  {o.type === 'category' ? (
                    <FolderSimpleIcon size={16} aria-hidden="true" />
                  ) : (
                    <HashIcon size={16} aria-hidden="true" />
                  )}
                </span>
                <span
                  className={`min-w-0 flex-1 truncate text-sm ${o.type === 'category' ? 'uppercase tracking-wide text-xs font-semibold text-text-muted' : 'text-text'}`}
                >
                  {o.name}
                </span>
                {muted && (
                  <span className="flex items-center gap-1 text-xs text-text-muted">
                    <BellSimpleSlashIcon size={12} aria-hidden="true" />
                    {formatMutedUntil(p?.muteEndsAt)}
                  </span>
                )}
                {p?.level && (
                  <span className="rounded-md bg-bg-elevated px-1.5 py-0.5 text-xs text-text-muted">
                    {levelLabel(p.level)}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={`Remove override for ${o.name}`}
                  onClick={() =>
                    savePref(o.type, o.id, { level: '', muted: false })
                  }
                  className="rounded p-1 text-text-subtle hover:bg-bg-elevated hover:text-text"
                >
                  <XIcon size={12} weight="bold" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-5 flex justify-end">
        <button
          type="button"
          onClick={onClose}
          className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-black hover:bg-accent-hover pointer-coarse:w-full pointer-coarse:py-2.5"
        >
          Done
        </button>
      </div>
    </>
  );
}
