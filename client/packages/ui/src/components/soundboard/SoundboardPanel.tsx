import type { SoundboardSound } from '@meza/core';
import {
  listServerSounds,
  listUserSounds,
  useAudioSettingsStore,
  useAuthStore,
  useServerStore,
  useSoundStore,
  useVoiceStore,
} from '@meza/core';
import {
  MagnifyingGlassIcon,
  MegaphoneSimpleIcon,
  PencilSimpleIcon,
  PlusIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  StarIcon,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useCoarsePointer } from '../../hooks/useCoarsePointer.ts';
import { MenuView } from '../../menus/MenuView.tsx';
import { ObjectMenu } from '../../menus/ObjectMenu.tsx';
import type { MenuEntry } from '../../menus/types.ts';
import {
  recordPlayedSound,
  toggleFavoriteSound,
  useSoundboardPrefs,
} from '../../stores/soundboardPrefs.ts';
import {
  playSoundboardSound,
  preloadSounds,
  previewSoundboardSound,
  type SoundPlay,
  stopPreview,
  useSoundboardPlayback,
} from '../../utils/soundboardPlayer.ts';
import { EmojiDisplay } from '../chat/EmojiDisplay.tsx';

const EMPTY: never[] = [];
const COLUMNS = 4;

export interface SoundboardPanelProps {
  serverId?: string;
  /** Open the sound editor to add one. */
  onAddSound: () => void;
  /** Open the sound editor on a sound. */
  onEditSound?: (sound: SoundboardSound) => void;
  /** Whether the viewer may edit a sound. */
  canEdit?: (sound: SoundboardSound) => boolean;
  className?: string;
}

/**
 * The soundboard: search, then Favorites, Recent, the server's sounds and
 * your own, as large emoji tiles. Click plays to the call; the speaker on a
 * tile previews it to you alone. Holding or right-clicking a tile opens its
 * menu. Arrow keys move between tiles.
 */
export function SoundboardPanel({
  serverId,
  onAddSound,
  onEditSound,
  canEdit,
  className = '',
}: SoundboardPanelProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const personal = useSoundStore((s) => s.personal);
  const server = useSoundStore((s) =>
    serverId ? (s.byServer[serverId] ?? EMPTY) : EMPTY,
  );
  const serverName = useServerStore((s) =>
    serverId ? s.servers[serverId]?.name : undefined,
  );
  const { favorites, recents } = useSoundboardPrefs();
  const canPlay = useVoiceStore((s) => s.canUseSoundboard);
  const [query, setQuery] = useState('');
  const coolingDown = useCoolingDown();
  const touch = useCoarsePointer();
  const gridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isAuthenticated) return;
    listUserSounds().catch(() => {});
    if (serverId) listServerSounds(serverId).catch(() => {});
  }, [serverId, isAuthenticated]);

  const all = useMemo(() => [...server, ...personal], [server, personal]);
  useEffect(() => preloadSounds(all), [all]);
  useEffect(() => stopPreview, []);

  const sections = useMemo(() => {
    const byId = new Map(all.map((s) => [s.id, s]));
    const pick = (ids: string[]) => ids.flatMap((id) => byId.get(id) ?? []);
    const q = query.trim().toLowerCase();
    if (q) {
      const hits = all.filter((s) => s.name.toLowerCase().includes(q));
      return [{ title: 'Results', sounds: hits }];
    }
    return [
      { title: 'Favorites', sounds: pick(favorites) },
      { title: 'Recent', sounds: pick(recents).slice(0, COLUMNS) },
      { title: serverName ?? 'This server', sounds: server, add: !!serverId },
      { title: 'Your sounds', sounds: personal, add: !serverId },
    ].filter((s) => s.sounds.length > 0 || s.add);
  }, [all, favorites, recents, query, server, personal, serverId, serverName]);

  // Arrow keys move between tiles by where they sit, across sections.
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const next = neighbourTile(grid, e.key);
      if (next === undefined) return;
      e.preventDefault();
      next?.focus();
    };
    grid.addEventListener('keydown', onKeyDown);
    return () => grid.removeEventListener('keydown', onKeyDown);
  });

  if (all.length === 0) {
    return (
      <div className={`flex flex-col ${className}`}>
        <PanelHeader query={query} setQuery={setQuery} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
          <span className="flex size-14 items-center justify-center rounded-full bg-accent-subtle text-accent">
            <MegaphoneSimpleIcon size={28} weight="fill" aria-hidden="true" />
          </span>
          <p className="font-medium text-text">No sounds yet</p>
          <p className="max-w-60 text-sm text-text-muted">
            Add a short clip, give it a name and an emoji, and play it to
            everyone in the call.
          </p>
          <button
            type="button"
            onClick={onAddSound}
            className="mt-1 inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-2 text-sm font-medium text-black hover:bg-accent-hover"
          >
            <PlusIcon size={16} weight="bold" aria-hidden="true" />
            Add sound
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`flex min-h-0 flex-col ${className}`}>
      <PanelHeader query={query} setQuery={setQuery} />
      {!canPlay && (
        <p className="mx-3 mb-2 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">
          You can preview sounds, but you don't have permission to play them in
          this channel.
        </p>
      )}
      {touch && (
        <p className="px-3 pb-1 text-xs text-text-muted">
          Touch and hold a sound for more options.
        </p>
      )}
      <div ref={gridRef} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {sections.map((section) => (
          <section key={section.title} aria-label={section.title}>
            <h3 className="sticky top-0 z-10 bg-bg-overlay py-2 text-xs font-medium text-text-subtle">
              {section.title}
            </h3>
            <ul className="grid grid-cols-4 gap-2">
              {section.sounds.map((sound) => (
                <li key={sound.id}>
                  <SoundTile
                    sound={sound}
                    serverId={serverId}
                    favorite={favorites.includes(sound.id)}
                    canPlay={canPlay}
                    coolingDown={coolingDown}
                    onEdit={
                      onEditSound && canEdit?.(sound)
                        ? () => onEditSound(sound)
                        : undefined
                    }
                  />
                </li>
              ))}
              {'add' in section && section.add && !query && (
                <li>
                  <button
                    type="button"
                    data-sound-tile
                    onClick={onAddSound}
                    className="flex aspect-square w-full flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border-hover text-text-muted transition-colors hover:border-accent hover:text-accent motion-safe:active:scale-95"
                  >
                    <PlusIcon size={24} aria-hidden="true" />
                    <span className="text-xs font-medium">Add sound</span>
                  </button>
                </li>
              )}
            </ul>
          </section>
        ))}
        {query && sections[0]?.sounds.length === 0 && (
          <p className="py-8 text-center text-sm text-text-muted">
            No sounds match “{query.trim()}”.
          </p>
        )}
      </div>
      {coolingDown && <CooldownBar />}
    </div>
  );
}

/**
 * The tile an arrow key moves focus to from the focused one: undefined when
 * the key isn't an arrow or no tile has focus, null at an edge.
 */
function neighbourTile(grid: HTMLElement, key: string) {
  if (!key.startsWith('Arrow')) return undefined;
  const tiles = [...grid.querySelectorAll<HTMLElement>('[data-sound-tile]')];
  const i = tiles.indexOf(document.activeElement as HTMLElement);
  if (i === -1) return undefined;
  if (key === 'ArrowRight') return tiles[i + 1] ?? null;
  if (key === 'ArrowLeft') return tiles[i - 1] ?? null;
  const box = (t: HTMLElement) => t.getBoundingClientRect();
  const from = box(tiles[i] as HTMLElement);
  const down = key === 'ArrowDown';
  // The nearest row in that direction, then the tile closest across.
  const rows = tiles
    .map((t) => ({ t, r: box(t) }))
    .filter(({ r }) => (down ? r.top > from.top + 1 : r.top < from.top - 1));
  if (rows.length === 0) return null;
  const rowTop = down
    ? Math.min(...rows.map(({ r }) => r.top))
    : Math.max(...rows.map(({ r }) => r.top));
  const row = rows.filter(({ r }) => Math.abs(r.top - rowTop) < 1);
  row.sort(
    (a, b) => Math.abs(a.r.left - from.left) - Math.abs(b.r.left - from.left),
  );
  return row[0]?.t ?? null;
}

function PanelHeader({
  query,
  setQuery,
}: {
  query: string;
  setQuery: (q: string) => void;
}) {
  const muted = useAudioSettingsStore((s) => s.soundboardMuted);
  const setMuted = useAudioSettingsStore((s) => s.setSoundboardMuted);
  return (
    <div className="flex items-center gap-2 p-3">
      <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md bg-bg-surface px-2.5 text-text-muted ring-1 ring-transparent transition-shadow focus-within:ring-accent/60">
        <MagnifyingGlassIcon size={16} aria-hidden="true" />
        <input
          // biome-ignore lint/a11y/noAutofocus: opening the soundboard is asking to pick a sound
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search sounds"
          aria-label="Search sounds"
          className="min-w-0 flex-1 bg-transparent text-sm text-text outline-none placeholder:text-text-subtle"
        />
      </label>
      <button
        type="button"
        onClick={() => setMuted(!muted)}
        aria-pressed={muted}
        title={muted ? "Unmute others' sounds" : "Mute others' sounds"}
        aria-label="Mute others' soundboard sounds"
        className={`flex size-9 items-center justify-center rounded-md transition-colors hover:bg-bg-surface ${muted ? 'text-error' : 'text-text-muted hover:text-text'}`}
      >
        {muted ? (
          <SpeakerSlashIcon size={18} aria-hidden="true" />
        ) : (
          <SpeakerHighIcon size={18} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

/** A sound's menu: what the buttons on its tile do, for touch. */
function SoundMenu({
  sound,
  favorite,
  onEdit,
}: {
  sound: SoundboardSound;
  favorite: boolean;
  onEdit?: () => void;
}) {
  const entries: MenuEntry[] = [
    {
      kind: 'action',
      id: 'preview',
      label: 'Preview',
      hint: 'Only you hear it',
      group: 'primary',
    },
    {
      kind: 'action',
      id: 'favorite',
      label: favorite ? 'Unfavorite' : 'Favorite',
      group: 'primary',
    },
  ];
  if (onEdit)
    entries.push({
      kind: 'action',
      id: 'edit',
      label: 'Edit',
      group: 'manage',
    });
  return (
    <MenuView
      title={sound.name}
      entries={entries}
      onSelect={(id) => {
        if (id === 'preview') previewSoundboardSound(sound);
        else if (id === 'favorite') toggleFavoriteSound(sound.id);
        else if (id === 'edit') onEdit?.();
      }}
    />
  );
}

/**
 * The buttons over a tile show on hover, and only take the pointer then: on
 * touch, where there is no hover, a tap on them plays the sound.
 */
const tileButtonClass =
  'pointer-events-none absolute flex size-7 items-center justify-center rounded-md transition-opacity group-hover:pointer-events-auto';
const hoverButtonClass = `${tileButtonClass} bg-bg-elevated/90 text-text-muted opacity-0 group-hover:opacity-100`;

function SoundTile({
  sound,
  serverId,
  favorite,
  canPlay,
  coolingDown,
  onEdit,
}: {
  sound: SoundboardSound;
  serverId?: string;
  favorite: boolean;
  canPlay: boolean;
  coolingDown: boolean;
  onEdit?: () => void;
}) {
  const play = useSoundboardPlayback((s) =>
    s.playing.filter((p) => p.id === sound.id).at(-1),
  );
  const live = play && !play.preview;

  return (
    <ObjectMenu body={SoundMenu} props={{ sound, favorite, onEdit }}>
      <div className="group relative">
        <button
          type="button"
          data-sound-tile
          aria-disabled={!canPlay || coolingDown}
          aria-label={`Play ${sound.name}${favorite ? ', favorite' : ''}`}
          onClick={() => {
            if (!canPlay || coolingDown) return;
            stopPreview();
            playSoundboardSound(sound).then((ok) => {
              if (ok) recordPlayedSound(sound.id);
            });
          }}
          onKeyDown={(e) => {
            if (e.key === 'f') {
              e.preventDefault();
              toggleFavoriteSound(sound.id);
            } else if (e.key === 'p') {
              e.preventDefault();
              previewSoundboardSound(sound);
            } else if (e.key === 'e' && onEdit) {
              e.preventDefault();
              onEdit();
            }
          }}
          className={`flex aspect-square w-full flex-col items-center justify-center gap-1.5 rounded-lg px-1.5 pt-2 pb-1.5 transition-[background-color,transform] motion-safe:active:scale-95 ${
            live
              ? 'bg-accent-subtle ring-2 ring-accent'
              : 'bg-bg-tertiary hover:bg-bg-hover'
          } ${!canPlay || (coolingDown && !live) ? 'cursor-default opacity-70' : ''}`}
        >
          <span className="relative flex size-11 items-center justify-center">
            {play && <ProgressRing play={play} />}
            {sound.emoji ? (
              <EmojiDisplay
                emoji={sound.emoji}
                serverId={serverId}
                fontSize={28}
                imgClassName="size-7 object-contain"
              />
            ) : (
              <MegaphoneSimpleIcon
                size={24}
                weight="fill"
                className="text-text-muted"
                aria-hidden="true"
              />
            )}
          </span>
          <span className="w-full truncate text-center text-xs font-medium text-text">
            {sound.name}
          </span>
        </button>
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Preview ${sound.name}`}
          title="Preview (only you hear it)"
          onPointerEnter={() => previewSoundboardSound(sound)}
          onPointerLeave={stopPreview}
          onClick={() => previewSoundboardSound(sound)}
          className={`${hoverButtonClass} top-1 right-1 hover:text-text`}
        >
          <SpeakerHighIcon size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          tabIndex={-1}
          aria-label={
            favorite ? `Unfavorite ${sound.name}` : `Favorite ${sound.name}`
          }
          aria-pressed={favorite}
          onClick={() => toggleFavoriteSound(sound.id)}
          className={`top-1 left-1 hover:text-warning ${
            favorite ? `${tileButtonClass} text-warning` : hoverButtonClass
          }`}
        >
          <StarIcon
            size={14}
            weight={favorite ? 'fill' : 'regular'}
            aria-hidden="true"
          />
        </button>
        {onEdit && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={`Edit ${sound.name}`}
            onClick={onEdit}
            className={`${hoverButtonClass} right-1 bottom-6 hover:text-text`}
          >
            <PencilSimpleIcon size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </ObjectMenu>
  );
}

/** A ring around the emoji that empties as the sound plays. */
function ProgressRing({ play }: { play: SoundPlay }) {
  const r = 20;
  const c = 2 * Math.PI * r;
  const elapsed = Math.min(play.duration, Date.now() - play.startedAt);
  return (
    <svg
      viewBox="0 0 44 44"
      className="absolute inset-0 -rotate-90"
      aria-hidden="true"
    >
      <circle
        cx="22"
        cy="22"
        r={r}
        fill="none"
        strokeWidth="3"
        className="stroke-border"
      />
      <circle
        key={play.startedAt}
        cx="22"
        cy="22"
        r={r}
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={c}
        className={`${play.preview ? 'stroke-text-muted' : 'stroke-accent'} motion-reduce:[animation:none]`}
        style={{
          strokeDashoffset: 0,
          animation: `soundboard-ring ${play.duration}ms linear ${-elapsed}ms forwards`,
          ['--ring' as string]: `${c}px`,
        }}
      />
    </svg>
  );
}

/** A thin bar along the bottom that drains while the cooldown runs. */
function CooldownBar() {
  const until = useSoundboardPlayback((s) => s.cooldownUntil);
  return (
    <div className="h-0.5 bg-border" aria-hidden="true">
      <div
        key={until}
        className="h-full origin-left bg-accent motion-reduce:hidden"
        style={{
          animation: `soundboard-cooldown ${until - Date.now()}ms linear forwards`,
        }}
      />
    </div>
  );
}

/** Whether the cooldown after this user's last play is still running. */
function useCoolingDown(): boolean {
  const until = useSoundboardPlayback((s) => s.cooldownUntil);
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
