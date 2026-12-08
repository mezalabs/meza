import {
  FileArchiveIcon,
  FileAudioIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FilePdfIcon,
  FileTextIcon,
  FileVideoIcon,
  type Icon,
} from '@phosphor-icons/react';

export function formatSize(bytes: bigint): string {
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

interface FileVisual {
  Icon: Icon;
  /** Short type label for the details view and status bar */
  label: string;
  /** Text colour class for the glyph */
  tone: string;
}

const ARCHIVE = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|zst)$/i;
const CODE =
  /\.(js|jsx|ts|tsx|json|go|rs|py|rb|java|kt|c|h|cpp|hpp|cs|sh|ya?ml|toml|html|css|sql|proto)$/i;
const TEXT = /\.(txt|md|rtf|log|csv|docx?|odt)$/i;

/**
 * Pick a glyph and tint by content type, falling back to the extension.
 * Tints stay muted so the mint accent keeps meaning "interactive".
 */
export function fileVisual(contentType: string, name: string): FileVisual {
  const ct = contentType.toLowerCase();
  if (ct.startsWith('image/'))
    return { Icon: FileImageIcon, label: 'Image', tone: 'text-info' };
  if (ct.startsWith('video/'))
    return { Icon: FileVideoIcon, label: 'Video', tone: 'text-[#b48cf2]' };
  if (ct.startsWith('audio/'))
    return { Icon: FileAudioIcon, label: 'Audio', tone: 'text-warning' };
  if (ct === 'application/pdf' || /\.pdf$/i.test(name))
    return { Icon: FilePdfIcon, label: 'PDF', tone: 'text-error' };
  if (ARCHIVE.test(name) || /zip|compressed|x-tar/.test(ct))
    return { Icon: FileArchiveIcon, label: 'Archive', tone: 'text-warning' };
  if (CODE.test(name))
    return { Icon: FileCodeIcon, label: 'Code', tone: 'text-accent-muted' };
  if (ct.startsWith('text/') || TEXT.test(name))
    return { Icon: FileTextIcon, label: 'Document', tone: 'text-text-muted' };
  return { Icon: FileIcon, label: 'File', tone: 'text-text-muted' };
}
