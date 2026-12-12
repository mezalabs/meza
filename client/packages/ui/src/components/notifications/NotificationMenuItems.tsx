import type { NotifyLevel, NotifyScope } from '@meza/core';
import { CaretRightIcon } from '@phosphor-icons/react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import {
  formatMutedUntil,
  LEVELS,
  levelLabel,
  MUTE_DURATIONS,
} from './NotificationControls.tsx';
import {
  muteFor,
  savePref,
  unmute,
  useInheritedLevel,
  useOwnMuted,
  usePref,
} from './state.ts';

const item =
  'flex cursor-default items-center gap-2 rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle';
const sub =
  'min-w-[200px] rounded-lg bg-bg-elevated p-1 shadow-lg animate-scale-in';

type MenuScope = 'server' | 'category' | 'channel' | 'dm';

const NOUN: Record<MenuScope, string> = {
  server: 'server',
  category: 'category',
  channel: 'channel',
  dm: 'conversation',
};

/** "Mute channel ▸ durations", or "Unmute channel" while muted. */
export function MuteMenuItem({
  scope,
  id,
  noun,
}: {
  scope: MenuScope;
  id: string;
  noun?: string;
}) {
  const type: NotifyScope = scope === 'dm' ? 'channel' : scope;
  const pref = usePref(type, id);
  const muted = useOwnMuted(type, id);
  const n = noun ?? NOUN[scope];

  if (muted) {
    return (
      <ContextMenu.Item className={item} onSelect={() => unmute(type, id)}>
        <span className="flex flex-col">
          <span>Unmute {n}</span>
          <span className="text-xs text-text-muted">
            Muted · {formatMutedUntil(pref?.muteEndsAt).toLowerCase()}
          </span>
        </span>
      </ContextMenu.Item>
    );
  }
  return (
    <ContextMenu.Sub>
      <ContextMenu.SubTrigger className={item}>
        <span className="flex-1">Mute {n}</span>
        <CaretRightIcon size={12} aria-hidden="true" />
      </ContextMenu.SubTrigger>
      <ContextMenu.Portal>
        <ContextMenu.SubContent className={sub} sideOffset={4}>
          {MUTE_DURATIONS.map((d) => (
            <ContextMenu.Item
              key={d.label}
              className={item}
              onSelect={() => muteFor(type, id, d.ms)}
            >
              {d.label}
            </ContextMenu.Item>
          ))}
        </ContextMenu.SubContent>
      </ContextMenu.Portal>
    </ContextMenu.Sub>
  );
}

/** "Notifications ▸" with the inherit row and the three levels. */
export function LevelMenuItem({
  scope,
  id,
  serverId,
  groupId,
}: {
  scope: 'category' | 'channel';
  id: string;
  serverId: string;
  groupId?: string;
}) {
  const own = usePref(scope, id)?.level || undefined;
  const inherited = useInheritedLevel(scope, serverId, groupId);
  const inheritLabel =
    scope === 'channel' && groupId
      ? 'Use category default'
      : 'Use server default';

  return (
    <ContextMenu.Sub>
      <ContextMenu.SubTrigger className={item}>
        <span className="flex-1">Notifications</span>
        <span className="text-xs text-text-subtle">
          {own ? levelLabel(own) : 'Default'}
        </span>
        <CaretRightIcon size={12} aria-hidden="true" />
      </ContextMenu.SubTrigger>
      <ContextMenu.Portal>
        <ContextMenu.SubContent className={sub} sideOffset={4}>
          <ContextMenu.RadioGroup
            value={own ?? 'inherit'}
            onValueChange={(v) =>
              savePref(scope, id, {
                level: v === 'inherit' ? '' : (v as NotifyLevel),
              })
            }
          >
            <Radio value="inherit">
              <span className="flex flex-col">
                <span>{inheritLabel}</span>
                <span className="text-xs text-text-muted">
                  {levelLabel(inherited)}
                </span>
              </span>
            </Radio>
            <ContextMenu.Separator className="my-1 h-px bg-border" />
            {LEVELS.map((l) => (
              <Radio key={l.value} value={l.value}>
                {l.label}
              </Radio>
            ))}
          </ContextMenu.RadioGroup>
        </ContextMenu.SubContent>
      </ContextMenu.Portal>
    </ContextMenu.Sub>
  );
}

function Radio({
  value,
  children,
}: {
  value: string;
  children: React.ReactNode;
}) {
  return (
    <ContextMenu.RadioItem value={value} className={`${item} pl-8 relative`}>
      <span className="absolute left-3 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-text-subtle">
        <ContextMenu.ItemIndicator>
          <span className="block h-1.5 w-1.5 rounded-full bg-accent" />
        </ContextMenu.ItemIndicator>
      </span>
      {children}
    </ContextMenu.RadioItem>
  );
}

export const menuItemClass = item;
export const menuContentClass =
  'min-w-[200px] rounded-lg bg-bg-elevated p-1 shadow-lg animate-scale-in';
