// Names another person chose (an attachment's filename, a remote server's
// name) are shown to someone who didn't pick them. Invisible formatting
// characters in them can lie about what they say: a right-to-left override
// makes "invoice\u202Efdp.exe" read as "invoiceexe.pdf". Attachment names
// travel inside the E2EE payload, so only the client can catch this.

/**
 * Always removed: C0 and C1 controls and DEL, soft hyphen, the Arabic
 * letter mark, zero-width space, LRM/RLM, line and paragraph separators,
 * bidi embeddings and overrides, word joiner and invisible operators,
 * bidi isolates, and the BOM / zero-width no-break space.
 */
// biome-ignore lint/complexity/useRegexLiterals: a literal would put control characters in the source
const ALWAYS = new RegExp(
  '[\\u0000-\\u001F\\u007F-\\u009F\\u00AD\\u061C\\u200B\\u200E\\u200F\\u2028-\\u202E\\u2060-\\u2064\\u2066-\\u206F\\uFEFF]',
  'gu',
);

/** Before a ZWJ that joins an emoji sequence: an emoji, a skin tone, VS16. */
// Alternations, not character classes: V8 fails `[\p{…}]$` on astral
// characters such as most emoji.
const EMOJI_BEFORE =
  /(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F)$/u;
const EMOJI_AFTER = /^\p{Extended_Pictographic}/u;
const LETTER_BEFORE = /(?:\p{L}|\p{M})$/u;
const LETTER_AFTER = /^(?:\p{L}|\p{M})/u;

/**
 * `s` without the invisible characters that can disguise it. The two
 * joiners stay only where text needs them: ZWJ inside an emoji sequence
 * (👨‍👩‍👧), ZWNJ between letters (Persian, Indic scripts). Anywhere else,
 * between dots and Latin letters of an extension say, they go too.
 */
export function stripInvisibleControls(s: string): string {
  const cleaned = s.replace(ALWAYS, '');
  if (!/[\u200C\u200D]/.test(cleaned)) return cleaned;
  let out = '';
  const chars = Array.from(cleaned);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '\u200D' || c === '\u200C') {
      const before = out;
      const after = chars.slice(i + 1).join('');
      const keep =
        c === '\u200D'
          ? EMOJI_BEFORE.test(before) && EMOJI_AFTER.test(after)
          : LETTER_BEFORE.test(before) && LETTER_AFTER.test(after);
      if (keep) out += c;
      continue;
    }
    out += c;
  }
  return out;
}

/** At most `max` code points, never splitting a surrogate pair. */
export function truncateCodePoints(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join('');
}

export const MAX_FILENAME_LENGTH = 255;

/**
 * An attachment name as it may be shown and saved: invisible controls
 * stripped, trimmed, and at most 255 code points, keeping a short
 * extension when it has to cut. Never empty.
 */
export function sanitizeFilename(name: string): string {
  const cleaned = stripInvisibleControls(name).trim();
  if (cleaned === '') return 'file';
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_FILENAME_LENGTH) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 ? Array.from(cleaned.slice(dot)) : [];
  if (ext.length > 1 && ext.length <= 16) {
    return (
      chars.slice(0, MAX_FILENAME_LENGTH - ext.length).join('') + ext.join('')
    );
  }
  return chars.slice(0, MAX_FILENAME_LENGTH).join('');
}
