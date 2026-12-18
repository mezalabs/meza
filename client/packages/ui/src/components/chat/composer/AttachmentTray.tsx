import type { EncryptedUploadResult, SpaceEntry } from '@meza/core';
import {
  ArrowClockwiseIcon,
  EyeIcon,
  EyeSlashIcon,
  FolderOpenIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useState } from 'react';
import { fileVisual, formatSize } from '../../spaces/fileVisuals.tsx';

/** A file attached in the composer, from pick to the end of its upload. */
export interface PendingFile {
  id: string;
  file: File;
  /** Object URL for a picture the browser can draw, else null (file chip). */
  preview: string | null;
  isSpoiler: boolean;
  status: 'ready' | 'queued' | 'uploading' | 'done' | 'failed';
  /** Upload percent while uploading; 0 while it is still being encrypted. */
  progress: number;
  error: string | null;
  /** The channel it was staged in: it shows and sends only there. */
  channelId: string;
  /**
   * Kept once uploaded, so sending again after a failure skips this one.
   * Its file key is wrapped for `channelId`, the only place it sends.
   */
  result?: EncryptedUploadResult;
}

interface AttachmentTrayProps {
  files: PendingFile[];
  refs: SpaceEntry[];
  sending: boolean;
  onRemove: (id: string) => void;
  onRemoveRef: (id: string) => void;
  onToggleSpoiler: (id: string) => void;
  onRetry: () => void;
}

const TILE_HEIGHT = 'h-[68px]';
/** Controls that show on hover and keyboard focus. */
const ON_HOVER =
  'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity';
/** The remove button also stays visible on touch screens, which can't hover. */
const REVEAL = `${ON_HOVER} pointer-coarse:opacity-100`;

/**
 * The row of attachments at the top of the composer, inside its border:
 * pictures as rounded thumbnails at their own aspect ratio, anything else as
 * a compact file chip. It scrolls sideways when there are more than fit.
 */
export function AttachmentTray({
  files,
  refs,
  sending,
  onRemove,
  onRemoveRef,
  onToggleSpoiler,
  onRetry,
}: AttachmentTrayProps) {
  return (
    <ul
      className="flex gap-2 overflow-x-auto px-3 pt-3 pb-1 [scrollbar-width:thin]"
      aria-label="Attachments"
    >
      {refs.map((ref) => (
        <li
          key={ref.id}
          className={`group relative flex-shrink-0 ${TILE_HEIGHT}`}
        >
          <FileChip
            icon={
              <FolderOpenIcon
                size={22}
                className="text-accent-muted"
                aria-hidden="true"
              />
            }
            name={ref.name}
            detail="From Space"
            title="From this channel's Space. Sent as a link to the file, not a copy."
          />
          <RemoveButton
            label={`Remove ${ref.name}`}
            onClick={() => onRemoveRef(ref.id)}
          />
        </li>
      ))}
      {files.map((pf) => (
        <PendingTile
          key={pf.id}
          pf={pf}
          sending={sending}
          onRemove={() => onRemove(pf.id)}
          onToggleSpoiler={() => onToggleSpoiler(pf.id)}
          onRetry={onRetry}
        />
      ))}
    </ul>
  );
}

function PendingTile({
  pf,
  sending,
  onRemove,
  onToggleSpoiler,
  onRetry,
}: {
  pf: PendingFile;
  sending: boolean;
  onRemove: () => void;
  onToggleSpoiler: () => void;
  onRetry: () => void;
}) {
  // A picture the browser turns out not to draw falls back to a file chip.
  const [broken, setBroken] = useState(false);
  const busy = pf.status === 'queued' || pf.status === 'uploading';
  const name = pf.file.name;

  return (
    <li
      className={`group relative flex-shrink-0 rounded-xl ${TILE_HEIGHT}`}
      title={pf.error ?? name}
    >
      <span className="sr-only">
        {name}, {statusLabel(pf)}
      </span>
      {pf.preview && !broken ? (
        <img
          src={pf.preview}
          alt=""
          draggable={false}
          onError={() => setBroken(true)}
          className={`h-full w-auto min-w-[56px] max-w-[200px] rounded-xl border border-border/60 object-cover ${
            pf.isSpoiler ? 'blur-md' : ''
          }`}
        />
      ) : (
        <FileChip
          icon={<FileGlyph file={pf.file} />}
          name={name}
          detail={formatSize(BigInt(pf.file.size))}
        />
      )}

      {/* Upload state: a dimmed tile with a ring that fills as it goes up */}
      {busy && (
        <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/45">
          <ProgressRing percent={pf.progress} />
        </div>
      )}
      {pf.status === 'failed' && (
        <button
          type="button"
          onClick={onRetry}
          disabled={sending}
          className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 rounded-xl bg-black/60 text-[11px] font-medium text-white ring-2 ring-error ring-inset"
          aria-label={`Retry sending ${name}`}
        >
          <WarningCircleIcon size={18} className="text-error" aria-hidden />
          <span className="flex items-center gap-1">
            <ArrowClockwiseIcon size={11} aria-hidden="true" /> Retry
          </span>
        </button>
      )}

      {/* Spoiler toggle, for pictures only, until the send starts */}
      {pf.preview && !broken && !sending && pf.status !== 'failed' && (
        <button
          type="button"
          onClick={onToggleSpoiler}
          className={`absolute bottom-1 left-1 flex h-6 w-6 items-center justify-center rounded-full bg-black/65 text-white hover:bg-black/80 ${
            pf.isSpoiler ? '' : ON_HOVER
          }`}
          aria-label={
            pf.isSpoiler
              ? `Unmark ${name} as spoiler`
              : `Mark ${name} as spoiler`
          }
          aria-pressed={pf.isSpoiler}
          title={
            pf.isSpoiler ? 'Spoiler: hidden until clicked' : 'Mark as spoiler'
          }
        >
          {pf.isSpoiler ? (
            <EyeSlashIcon size={13} weight="bold" aria-hidden="true" />
          ) : (
            <EyeIcon size={13} weight="bold" aria-hidden="true" />
          )}
        </button>
      )}

      <RemoveButton
        label={busy ? `Cancel ${name}` : `Remove ${name}`}
        onClick={onRemove}
        // Always visible while uploading: it's the way to cancel this one.
        visible={busy || pf.status === 'failed'}
      />
    </li>
  );
}

function statusLabel(pf: PendingFile): string {
  switch (pf.status) {
    case 'queued':
      return 'waiting to upload';
    case 'uploading':
      return pf.progress > 0 ? `uploading, ${pf.progress}%` : 'encrypting';
    case 'failed':
      return `failed: ${pf.error ?? 'upload failed'}`;
    case 'done':
      return 'uploaded';
    default:
      return 'ready to send';
  }
}

function FileChip({
  icon,
  name,
  detail,
  title,
}: {
  icon: React.ReactNode;
  name: string;
  detail: string;
  title?: string;
}) {
  return (
    <div
      className="flex h-full w-[200px] items-center gap-2.5 rounded-xl border border-border/60 bg-bg-elevated px-3"
      title={title}
    >
      <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-bg-surface">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-text">{name}</p>
        <p className="truncate text-xs text-text-muted">{detail}</p>
      </div>
    </div>
  );
}

function RemoveButton({
  label,
  onClick,
  visible,
}: {
  label: string;
  onClick: () => void;
  visible?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      // Focused, Delete, Backspace and Escape remove it too.
      onKeyDown={(e) => {
        if (['Delete', 'Backspace', 'Escape'].includes(e.key)) {
          e.preventDefault();
          onClick();
        }
      }}
      className={`absolute top-1 right-1 z-10 flex h-[22px] w-[22px] items-center justify-center rounded-full bg-black/65 text-white shadow-sm hover:bg-error ${
        visible ? '' : REVEAL
      }`}
      aria-label={label}
      title={label}
    >
      <XIcon size={11} weight="bold" aria-hidden="true" />
    </button>
  );
}

/** Spins until the first progress arrives (it's still being encrypted). */
function ProgressRing({ percent }: { percent: number }) {
  const indeterminate = percent === 0;
  const r = 11;
  const c = 2 * Math.PI * r;
  return (
    <svg
      width="28"
      height="28"
      viewBox="0 0 28 28"
      className={indeterminate ? 'animate-spin' : undefined}
      aria-hidden="true"
    >
      <circle
        cx="14"
        cy="14"
        r={r}
        fill="none"
        stroke="white"
        strokeOpacity="0.3"
        strokeWidth="3"
      />
      <circle
        cx="14"
        cy="14"
        r={r}
        fill="none"
        stroke="white"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={indeterminate ? c * 0.7 : c * (1 - percent / 100)}
        transform="rotate(-90 14 14)"
        className="transition-[stroke-dashoffset] duration-150"
      />
    </svg>
  );
}

function FileGlyph({ file }: { file: File }) {
  const { Icon, tone } = fileVisual(file.type, file.name);
  return <Icon size={22} className={tone} aria-hidden="true" />;
}
