import type { SoundboardSound } from '@meza/core';
import {
  createSound,
  deleteSound,
  UploadPurpose,
  updateSound,
  uploadFile,
} from '@meza/core';
import {
  MusicNotesIcon,
  PauseIcon,
  PlayIcon,
  SmileyIcon,
  SpeakerHighIcon,
  SpeakerLowIcon,
  TrashIcon,
  UploadSimpleIcon,
  XIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  playClip,
  previewSoundboardSound,
  soundGain,
} from '../../utils/soundboardPlayer.ts';
import {
  type ClipRange,
  decodeSoundFile,
  encodeClipWav,
  formatSeconds,
  initialClip,
  MAX_SOUND_SECONDS,
  moveClipEdge,
  SOUND_FILE_ACCEPT,
  waveformPeaks,
} from '../../utils/soundClip.ts';
import { openFileDialog } from '../../utils/uiTiming.ts';
import { EmojiDisplay } from '../chat/EmojiDisplay.tsx';
import { EmojiPicker } from '../chat/EmojiPicker.tsx';
import { settingsErrorMessage } from '../settings/settingsErrors.ts';

const NAME_REGEX = /^[a-zA-Z0-9 _-]{2,32}$/;
const BINS = 96;

export interface SoundEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The server whose soundboard is open, if any. */
  serverId?: string;
  /** Whether the viewer may add sounds to that server. */
  canManageServer?: boolean;
  /** Edit this sound instead of adding one. */
  sound?: SoundboardSound;
}

/**
 * Adds a sound (pick or drop a file, trim it to MAX_SOUND_SECONDS on its
 * waveform, name it, give it an emoji and a volume) or edits one.
 */
export function SoundEditorDialog(props: SoundEditorDialogProps) {
  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 data-[state=open]:animate-fade-in" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[30rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-y-auto rounded-xl border border-border bg-bg-overlay shadow-lg data-[state=open]:animate-scale-in"
          aria-describedby={undefined}
          data-sound-editor
          onOpenAutoFocus={(e) => {
            // Start on the drop zone or the name, not the close button.
            const first = document.querySelector<HTMLElement>(
              '[data-sound-editor] [data-autofocus]',
            );
            if (first) {
              e.preventDefault();
              first.focus();
            }
          }}
        >
          {props.open && <EditorBody {...props} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function EditorBody({
  onOpenChange,
  serverId,
  canManageServer = false,
  sound,
}: SoundEditorDialogProps) {
  const editing = !!sound;
  const [audio, setAudio] = useState<AudioBuffer | null>(null);
  const [clip, setClip] = useState<ClipRange>({ start: 0, end: 0 });
  const [name, setName] = useState(sound?.name ?? '');
  const [emoji, setEmoji] = useState(sound?.emoji ?? '');
  const [volume, setVolume] = useState(sound ? soundGain(sound) : 1);
  const [toServer, setToServer] = useState(!!serverId && canManageServer);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function onFile(file: File) {
    setError('');
    try {
      const decoded = await decodeSoundFile(file);
      setAudio(decoded);
      setClip(initialClip(decoded.duration));
      if (!name) {
        setName(
          file.name
            .replace(/\.[^.]+$/, '')
            .replace(/[^a-zA-Z0-9 _-]/g, ' ')
            .trim()
            .slice(0, 32),
        );
      }
    } catch {
      setError("Couldn't read that file. Try an mp3, wav, ogg or m4a.");
    }
  }

  async function save() {
    const trimmed = name.trim();
    if (!NAME_REGEX.test(trimmed)) {
      setError('Name it with 2–32 letters, numbers, spaces, _ or -.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (sound) {
        await updateSound(sound.id, { name: trimmed, emoji, volume });
      } else if (audio) {
        const wav = new File([encodeClipWav(audio, clip)], `${trimmed}.wav`, {
          type: 'audio/wav',
        });
        const { attachmentId } = await uploadFile(
          wav,
          UploadPurpose.SOUNDBOARD,
        );
        await createSound(
          trimmed,
          attachmentId,
          toServer ? serverId : undefined,
          {
            emoji,
            volume,
          },
        );
      }
      onOpenChange(false);
    } catch (err) {
      setError(
        settingsErrorMessage(err, "Couldn't save this sound. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!sound) return;
    setBusy(true);
    try {
      await deleteSound(sound.id, sound.serverId);
      onOpenChange(false);
    } catch (err) {
      setError(settingsErrorMessage(err, "Couldn't delete this sound."));
      setBusy(false);
    }
  }

  return (
    <>
      <div className="flex items-center justify-between px-5 pt-5 pb-3">
        <Dialog.Title className="text-base font-semibold text-text">
          {editing ? 'Edit sound' : 'Add a sound'}
        </Dialog.Title>
        <Dialog.Close
          className="flex size-8 items-center justify-center rounded-md text-text-muted hover:bg-bg-surface hover:text-text"
          aria-label="Close"
        >
          <XIcon size={18} weight="bold" aria-hidden="true" />
        </Dialog.Close>
      </div>

      <div className="flex flex-col gap-4 px-5 pb-5">
        {!editing &&
          (audio ? (
            <ClipEditor
              audio={audio}
              clip={clip}
              setClip={setClip}
              volume={volume}
              onReplace={onFile}
            />
          ) : (
            <DropZone onFile={onFile} />
          ))}

        {(editing || audio) && (
          <>
            <div className="flex items-end gap-3">
              <EmojiField
                emoji={emoji}
                setEmoji={setEmoji}
                serverId={serverId}
              />
              <label className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className="text-xs font-medium text-text-muted">
                  Name
                </span>
                <input
                  data-autofocus={editing || undefined}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={32}
                  placeholder="airhorn"
                  className="h-11 rounded-md border border-border bg-bg-surface px-3 text-sm text-text outline-none placeholder:text-text-subtle focus:border-accent"
                />
              </label>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="flex justify-between text-xs font-medium text-text-muted">
                Volume
                <span className="tabular-nums">
                  {Math.round(volume * 100)}%
                </span>
              </span>
              <span className="flex items-center gap-2 text-text-muted">
                <SpeakerLowIcon size={16} aria-hidden="true" />
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={5}
                  value={Math.round(volume * 100)}
                  onChange={(e) => setVolume(Number(e.target.value) / 100)}
                  aria-label="Volume"
                  className="h-2 flex-1 accent-accent"
                />
                <SpeakerHighIcon size={16} aria-hidden="true" />
                {sound && (
                  <button
                    type="button"
                    onClick={() => previewSoundboardSound({ ...sound, volume })}
                    className="ml-1 flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-text-muted hover:bg-bg-surface hover:text-text"
                  >
                    <PlayIcon size={14} weight="fill" aria-hidden="true" />
                    Preview
                  </button>
                )}
              </span>
            </label>

            {!editing && serverId && canManageServer && (
              <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1.5 text-xs font-medium text-text-muted">
                  Add to
                </legend>
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-bg-surface p-1">
                  {[
                    { value: true, label: 'This server' },
                    { value: false, label: 'Just me' },
                  ].map((o) => (
                    <label
                      key={o.label}
                      className={`flex h-9 cursor-pointer items-center justify-center rounded-md text-sm font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus ${
                        toServer === o.value
                          ? 'bg-bg-elevated text-text shadow-sm'
                          : 'text-text-muted hover:text-text'
                      }`}
                    >
                      <input
                        type="radio"
                        name="sound-destination"
                        className="sr-only"
                        checked={toServer === o.value}
                        onChange={() => setToServer(o.value)}
                      />
                      {o.label}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
          </>
        )}

        {error && (
          <p role="alert" className="text-sm text-error">
            {error}
          </p>
        )}
      </div>

      {(editing || audio) && (
        <div className="flex items-center gap-2 border-t border-border px-5 py-3">
          {editing &&
            (confirmDelete ? (
              <button
                type="button"
                onClick={remove}
                disabled={busy}
                className="h-9 rounded-md bg-error px-3 text-sm font-medium text-white hover:bg-error/85"
              >
                Delete for everyone
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex h-9 items-center gap-1.5 rounded-md px-3 text-sm font-medium text-error hover:bg-error/10"
              >
                <TrashIcon size={16} aria-hidden="true" />
                Delete
              </button>
            ))}
          <span className="flex-1" />
          <Dialog.Close className="h-9 rounded-md px-3 text-sm font-medium text-text-muted hover:bg-bg-surface hover:text-text">
            Cancel
          </Dialog.Close>
          <button
            type="button"
            onClick={save}
            disabled={busy}
            className="h-9 rounded-md bg-accent px-4 text-sm font-medium text-black hover:bg-accent-hover disabled:opacity-60"
          >
            {busy ? 'Saving…' : editing ? 'Save' : 'Add sound'}
          </button>
        </div>
      )}
    </>
  );
}

function DropZone({ onFile }: { onFile: (file: File) => void }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return (
    <button
      type="button"
      data-autofocus
      onClick={() => openFileDialog(input.current)}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const file = e.dataTransfer.files[0];
        if (file) onFile(file);
      }}
      className={`flex flex-col items-center gap-2 rounded-lg border-2 border-dashed px-6 py-10 text-center transition-colors ${
        over
          ? 'border-accent bg-accent-subtle'
          : 'border-border-hover hover:border-accent hover:bg-bg-surface'
      }`}
    >
      <span className="flex size-12 items-center justify-center rounded-full bg-accent-subtle text-accent">
        <UploadSimpleIcon size={24} aria-hidden="true" />
      </span>
      <span className="font-medium text-text">
        Drop a sound, or pick a file
      </span>
      <span className="text-xs text-text-muted">
        mp3, wav, ogg or m4a · you'll trim it to {MAX_SOUND_SECONDS} seconds
      </span>
      <input
        ref={input}
        type="file"
        accept={SOUND_FILE_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = '';
        }}
      />
    </button>
  );
}

/** The waveform with draggable start and end handles, and a preview. */
function ClipEditor({
  audio,
  clip,
  setClip,
  volume,
  onReplace,
}: {
  audio: AudioBuffer;
  clip: ClipRange;
  setClip: (c: ClipRange) => void;
  volume: number;
  onReplace: (file: File) => void;
}) {
  const duration = audio.duration;
  const peaks = useMemo(() => waveformPeaks(audio, BINS), [audio]);
  /** Where the preview started: page clock time and clip offset. */
  const [playing, setPlaying] = useState<{ at: number; from: number } | null>(
    null,
  );
  const [playhead, setPlayhead] = useState(0);
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<'start' | 'end' | null>(null);
  const stopClip = useRef<(() => void) | null>(null);
  const replace = useRef<HTMLInputElement>(null);

  useEffect(() => () => stopClip.current?.(), []);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      setPlayhead(playing.from + (performance.now() - playing.at) / 1000);
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  function stop() {
    stopClip.current?.();
    stopClip.current = null;
    setPlaying(null);
  }

  function play() {
    stop();
    const end = playClip(audio, clip, volume, () => {
      if (stopClip.current === end) stop();
    });
    stopClip.current = end;
    setPlaying({ at: performance.now(), from: clip.start });
  }

  function secondsAt(e: PointerEvent) {
    const rect = track.current?.getBoundingClientRect();
    if (!rect) return 0;
    return ((e.clientX - rect.left) / rect.width) * duration;
  }

  function onPointerDown(e: PointerEvent) {
    const t = secondsAt(e);
    const edge =
      Math.abs(t - clip.start) < Math.abs(t - clip.end) ? 'start' : 'end';
    drag.current = edge;
    track.current?.setPointerCapture(e.pointerId);
    setClip(moveClipEdge(clip, edge, t, duration));
  }

  function onHandleKey(edge: 'start' | 'end', e: KeyboardEvent) {
    const step = e.shiftKey ? 1 : 0.1;
    const at = clip[edge];
    const to = {
      ArrowLeft: at - step,
      ArrowDown: at - step,
      ArrowRight: at + step,
      ArrowUp: at + step,
      Home: 0,
      End: duration,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    setClip(moveClipEdge(clip, edge, to, duration));
  }

  const pct = (t: number) => `${(t / duration) * 100}%`;
  const length = clip.end - clip.start;

  return (
    <div className="flex flex-col gap-2">
      <div
        ref={track}
        onPointerDown={onPointerDown}
        onPointerMove={(e) => {
          if (drag.current)
            setClip(moveClipEdge(clip, drag.current, secondsAt(e), duration));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        className="relative h-24 touch-none select-none rounded-lg bg-bg-surface"
      >
        <div className="absolute inset-x-2 inset-y-3 flex items-center gap-px">
          {peaks.map((p, i) => {
            const t = ((i + 0.5) / BINS) * duration;
            const inside = t >= clip.start && t <= clip.end;
            return (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed bins
                key={i}
                className={`flex-1 rounded-full ${inside ? 'bg-accent' : 'bg-text-subtle/40'}`}
                style={{ height: `${Math.max(6, p * 100)}%` }}
              />
            );
          })}
        </div>
        <div
          className="pointer-events-none absolute inset-y-0 rounded-md border-2 border-accent bg-accent/5"
          style={{ left: pct(clip.start), width: pct(length) }}
        />
        {playing && (
          <div
            className="pointer-events-none absolute inset-y-1 w-0.5 rounded bg-text"
            style={{ left: pct(playhead) }}
          />
        )}
        {(['start', 'end'] as const).map((edge) => (
          <div
            key={edge}
            role="slider"
            tabIndex={0}
            aria-label={edge === 'start' ? 'Clip start' : 'Clip end'}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration * 10) / 10}
            aria-valuenow={Math.round(clip[edge] * 10) / 10}
            aria-valuetext={formatSeconds(clip[edge])}
            onKeyDown={(e) => onHandleKey(edge, e)}
            className="absolute inset-y-0 -ml-2.5 flex w-5 cursor-ew-resize items-center justify-center rounded-md outline-none focus-visible:outline-2 focus-visible:outline-focus"
            style={{ left: pct(clip[edge]) }}
          >
            <span className="h-10 w-1.5 rounded-full bg-accent shadow" />
          </div>
        ))}
      </div>

      <div className="flex items-center gap-2 text-xs text-text-muted">
        <button
          type="button"
          onClick={playing ? stop : play}
          aria-label={playing ? 'Stop preview' : 'Preview clip'}
          className="flex size-9 items-center justify-center rounded-full bg-accent text-black hover:bg-accent-hover"
        >
          {playing ? (
            <PauseIcon size={16} weight="fill" aria-hidden="true" />
          ) : (
            <PlayIcon size={16} weight="fill" aria-hidden="true" />
          )}
        </button>
        <span className="tabular-nums">
          {formatSeconds(clip.start)} – {formatSeconds(clip.end)}
        </span>
        <span
          className={`rounded px-1.5 py-0.5 tabular-nums ${length >= MAX_SOUND_SECONDS - 0.05 ? 'bg-accent-subtle text-accent' : 'bg-bg-surface'}`}
        >
          {formatSeconds(length)} / {MAX_SOUND_SECONDS}s max
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => openFileDialog(replace.current)}
          className="flex h-8 items-center gap-1 rounded-md px-2 font-medium hover:bg-bg-surface hover:text-text"
        >
          <MusicNotesIcon size={14} aria-hidden="true" />
          Replace file
        </button>
        <input
          ref={replace}
          type="file"
          accept={SOUND_FILE_ACCEPT}
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onReplace(file);
            e.target.value = '';
          }}
        />
      </div>
    </div>
  );
}

function EmojiField({
  emoji,
  setEmoji,
  serverId,
}: {
  emoji: string;
  setEmoji: (e: string) => void;
  serverId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-text-muted">Emoji</span>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          aria-label={emoji ? 'Change emoji' : 'Pick an emoji'}
          className="flex size-11 items-center justify-center rounded-md border border-border bg-bg-surface text-text-muted hover:border-border-hover hover:text-text data-[state=open]:border-accent"
        >
          {emoji ? (
            <EmojiDisplay
              emoji={emoji}
              serverId={serverId}
              fontSize={24}
              imgClassName="size-6 object-contain"
            />
          ) : (
            <SmileyIcon size={22} aria-hidden="true" />
          )}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side="right"
            align="center"
            sideOffset={12}
            collisionPadding={16}
            className="z-[60] rounded-xl border border-border bg-bg-overlay shadow-lg"
          >
            <EmojiPicker
              serverId={serverId}
              onEmojiSelect={(text) => {
                setEmoji(text);
                setOpen(false);
              }}
            />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
