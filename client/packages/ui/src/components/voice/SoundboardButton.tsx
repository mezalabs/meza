import {
  hasPermission,
  listServerSounds,
  listUserSounds,
  Permissions,
  useAuthStore,
  useSoundStore,
  useVoiceStore,
} from '@meza/core';
import { MegaphoneSimpleIcon } from '@phosphor-icons/react';
import * as Popover from '@radix-ui/react-popover';
import { useEffect, useState } from 'react';
import { useViewerStanding } from '../../hooks/useViewerStanding.ts';
import { openServerSettingsPane } from '../../stores/tiling.ts';
import {
  type PlayableSound,
  playSoundboardSound,
  useSoundboardPlayback,
} from '../../utils/soundboardPlayer.ts';

const EMPTY: never[] = [];

/** The call controls' soundboard button and the sounds it opens. */
export function SoundboardButton({
  serverId,
  className,
}: {
  serverId?: string;
  className: string;
}) {
  const canUseSoundboard = useVoiceStore((s) => s.canUseSoundboard);
  const [open, setOpen] = useState(false);

  if (!canUseSoundboard) {
    return (
      <button
        type="button"
        disabled
        className="cursor-not-allowed px-4 py-3 text-text-muted/40"
        title="You don't have permission to use the soundboard here"
        aria-label="Soundboard (no permission)"
      >
        <MegaphoneSimpleIcon size={22} aria-hidden="true" />
      </button>
    );
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`${className} text-text-muted data-[state=open]:text-accent`}
          title="Soundboard"
          aria-label="Soundboard"
        >
          <MegaphoneSimpleIcon size={22} aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="z-50 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-bg-overlay p-3 shadow-lg data-[state=open]:animate-scale-in data-[state=closed]:animate-scale-out"
          side="top"
          sideOffset={8}
          collisionPadding={16}
          aria-label="Soundboard"
        >
          <SoundGrid serverId={serverId} onManage={() => setOpen(false)} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function SoundGrid({
  serverId,
  onManage,
}: {
  serverId?: string;
  onManage: () => void;
}) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const personal = useSoundStore((s) => s.personal);
  const server = useSoundStore((s) =>
    serverId ? (s.byServer[serverId] ?? EMPTY) : EMPTY,
  );
  const standing = useViewerStanding(serverId ?? '');
  // Server sounds are added in its settings, by those who manage them.
  const canManage =
    !!standing &&
    hasPermission(standing.permissions, Permissions.MANAGE_SOUNDBOARD);
  const playing = useSoundboardPlayback((s) => s.playing);
  const cooldownUntil = useSoundboardPlayback((s) => s.cooldownUntil);
  const coolingDown = useCoolingDown(cooldownUntil);

  useEffect(() => {
    if (!isAuthenticated) return;
    listUserSounds().catch(() => {});
    if (serverId) listServerSounds(serverId).catch(() => {});
  }, [serverId, isAuthenticated]);

  const sounds = [...server, ...personal];
  if (sounds.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-2 py-4 text-center text-sm text-text-muted">
        <p>No sounds yet.</p>
        {serverId && canManage && (
          <button
            type="button"
            className="text-accent hover:underline"
            onClick={() => {
              onManage();
              openServerSettingsPane(serverId, 'soundboard');
            }}
          >
            Add sounds
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-3 gap-1.5">
      {sounds.map((sound) => (
        <SoundTile
          key={sound.id}
          sound={sound}
          isPlaying={playing.includes(sound.id)}
          disabled={coolingDown}
        />
      ))}
    </div>
  );
}

function SoundTile({
  sound,
  isPlaying,
  disabled,
}: {
  sound: PlayableSound & { name: string };
  isPlaying: boolean;
  disabled: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => playSoundboardSound(sound)}
      aria-disabled={disabled}
      className={`min-h-11 truncate rounded-md px-2 py-2 text-xs font-medium transition-colors ${
        isPlaying
          ? 'bg-accent text-black'
          : 'bg-bg-surface text-text hover:bg-bg-elevated'
      } ${disabled && !isPlaying ? 'opacity-60' : ''}`}
      title={sound.name}
    >
      {sound.name}
    </button>
  );
}

/** Whether the cooldown that ends at `until` is still running. */
function useCoolingDown(until: number): boolean {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const left = until - Date.now();
    if (left <= 0) return;
    // A millisecond late, so a timer that fires early still ends it.
    const timer = setTimeout(() => setNow(Date.now()), left + 1);
    return () => clearTimeout(timer);
  }, [until]);
  return now < until;
}
