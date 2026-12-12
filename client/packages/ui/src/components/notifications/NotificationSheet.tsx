import {
  useChannelGroupStore,
  useChannelStore,
  useReadStateStore,
  useServerStore,
} from '@meza/core';
import {
  CheckCircleIcon,
  FolderSimpleIcon,
  GearIcon,
  HashIcon,
  UserIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import type { ReactNode } from 'react';
import { openChannelSettingsPane } from '../../stores/tiling.ts';
import { sheetClass } from '../spaces/SpaceDialogs.tsx';
import { MuteCard, ScopeNotificationPanel } from './NotificationControls.tsx';
import { markChannelRead, type SheetTarget, useNotifyUi } from './state.ts';

/** Long-press sheet on touch: the phone's context menu for a sidebar row. */
export function NotificationSheet() {
  const target = useNotifyUi((s) => s.sheet);
  const close = () => useNotifyUi.getState().openSheet(null);
  return (
    <Dialog.Root open={!!target} onOpenChange={(o) => !o && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in" />
        <Dialog.Content className={sheetClass} aria-describedby={undefined}>
          <div className="mx-auto -mt-2 mb-3 h-1 w-10 rounded-full bg-border md:hidden" />
          {target && <Body target={target} onClose={close} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Body({
  target,
  onClose,
}: {
  target: SheetTarget;
  onClose: () => void;
}) {
  const unread = useReadStateStore((s) =>
    target.kind === 'category' ? 0 : (s.byChannel[target.id]?.unreadCount ?? 0),
  );
  const markRead = unread > 0 && (
    <Action
      icon={<CheckCircleIcon size={20} aria-hidden="true" />}
      onClick={() => {
        markChannelRead(target.id);
        onClose();
      }}
    >
      Mark as read
    </Action>
  );
  const channels = useChannelStore((s) =>
    target.kind === 'dm' ? undefined : s.byServer[target.serverId],
  );
  const groups = useChannelGroupStore((s) =>
    target.kind === 'dm' ? undefined : s.byServer[target.serverId],
  );
  const server = useServerStore((s) =>
    target.kind === 'dm' ? undefined : s.servers[target.serverId],
  );

  if (target.kind === 'dm') {
    return (
      <>
        <Header
          icon={
            target.group ? (
              <UsersThreeIcon size={18} aria-hidden="true" />
            ) : (
              <UserIcon size={18} aria-hidden="true" />
            )
          }
          title={target.name}
          subtitle={target.group ? 'Group message' : 'Direct message'}
        />
        {markRead}
        <div className="mt-3">
          <MuteCard type="dm" id={target.id} name={target.name} />
        </div>
      </>
    );
  }

  if (target.kind === 'category') {
    const g = groups?.find((x) => x.id === target.id);
    const name = g?.name ?? 'Category';
    return (
      <>
        <Header
          icon={<FolderSimpleIcon size={18} aria-hidden="true" />}
          title={name}
          subtitle={server?.name}
        />
        <div className="mt-1">
          <ScopeNotificationPanel
            type="category"
            id={target.id}
            name={name}
            serverId={target.serverId}
          />
        </div>
      </>
    );
  }

  const ch = channels?.find((x) => x.id === target.id);
  const name = ch ? `#${ch.name}` : 'Channel';
  return (
    <>
      <Header
        icon={<HashIcon size={18} aria-hidden="true" />}
        title={ch?.name ?? 'Channel'}
        subtitle={server?.name}
      />
      {markRead}
      <div className="mt-3">
        <ScopeNotificationPanel
          type="channel"
          id={target.id}
          name={name}
          serverId={target.serverId}
          groupId={target.groupId}
        />
      </div>
      <div className="mt-3 border-t border-border pt-2">
        <Action
          icon={<GearIcon size={20} aria-hidden="true" />}
          onClick={() => {
            onClose();
            openChannelSettingsPane(target.serverId, target.id);
          }}
        >
          Channel settings
        </Action>
      </div>
    </>
  );
}

function Header({
  icon,
  title,
  subtitle,
}: {
  icon: ReactNode;
  title: string;
  subtitle?: string;
}) {
  return (
    <div className="mb-2 flex items-center gap-3">
      <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-bg-surface text-text-muted">
        {icon}
      </span>
      <div className="min-w-0">
        <Dialog.Title className="truncate text-base font-semibold text-text">
          {title}
        </Dialog.Title>
        {subtitle && (
          <p className="truncate text-xs text-text-muted">{subtitle}</p>
        )}
      </div>
    </div>
  );
}

function Action({
  icon,
  onClick,
  children,
}: {
  icon: ReactNode;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-sm text-text hover:bg-bg-surface"
    >
      <span className="text-text-muted">{icon}</span>
      {children}
    </button>
  );
}
