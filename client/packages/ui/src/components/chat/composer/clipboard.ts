import { type Fragment, type Schema, Slice } from 'prosemirror-model';
import {
  type EditorState,
  TextSelection,
  type Transaction,
} from 'prosemirror-state';
import {
  deserializeText,
  serializeFragment,
  wireFormatLength,
} from './serialize.ts';

/** Line endings from Windows and old Mac apps, as the composer's `\n`. */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Pasted plain text as a slice open at both ends, so its first line joins
 * the paragraph at the cursor and its last line takes the rest of it, the
 * way typing the same text would.
 */
export function pastedSlice(text: string, schema: Schema): Slice {
  const doc = deserializeText(normalizeNewlines(text), schema);
  return new Slice(doc.content, 1, 1);
}

/**
 * Puts text in place of a range, its tokens as nodes, and the cursor after
 * it. Replacing a selection would otherwise leave the new text selected, for
 * the next character to overwrite.
 */
export function insertWireText(
  state: EditorState,
  text: string,
  from: number,
  to: number,
): Transaction {
  const tr = state.tr.replace(from, to, pastedSlice(text, state.schema));
  const end = tr.doc.resolve(tr.mapping.map(to));
  return tr.setSelection(TextSelection.near(end, -1));
}

export type PastePlan =
  | { ok: true; tr: Transaction }
  | { ok: false; overBy: number };

/**
 * What pasting `text` over the selection does: the transaction, or how far
 * past `maxLength` the message would end up. The length filter drops an
 * oversized transaction without a word, so the caller says why instead.
 */
export function planPaste(
  state: EditorState,
  text: string,
  maxLength: number,
): PastePlan {
  const tr = state.tr
    .replaceSelection(pastedSlice(text, state.schema))
    .scrollIntoView();
  const length = wireFormatLength(tr.doc);
  if (length > maxLength) return { ok: false, overBy: length - maxLength };
  return { ok: true, tr };
}

/** The file a paste too long for a message becomes. */
export const PASTE_FILENAME = 'message.txt';

export interface PasteContext {
  /** The message's length limit, in wire-format characters. */
  maxLength: number;
  /** A file can be attached here: the main composer, with ATTACH_FILES and room. */
  canAttach: boolean;
  /** The largest attachment, in bytes. */
  maxFileBytes: number;
}

export type PasteDecision =
  /** It fits: insert it with this transaction. */
  | { kind: 'insert'; tr: Transaction }
  /** It doesn't fit: attach it as a text file, and leave the composer be. */
  | { kind: 'attach'; filename: string; text: string }
  /** It doesn't fit and can't be attached: say how far over it is. */
  | { kind: 'too-long'; overBy: number };

/**
 * What a paste does. One that would take the message over the limit, with
 * the text already there, becomes a text file when attaching is possible,
 * the whole paste and nothing else: the composer's text stays as it was.
 */
export function decidePaste(
  state: EditorState,
  text: string,
  ctx: PasteContext,
): PasteDecision {
  const plan = planPaste(state, text, ctx.maxLength);
  if (plan.ok) return { kind: 'insert', tr: plan.tr };
  if (ctx.canAttach && utf8Length(text) <= ctx.maxFileBytes) {
    return { kind: 'attach', filename: PASTE_FILENAME, text };
  }
  return { kind: 'too-long', overBy: plan.overBy };
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The plain text the composer puts on the clipboard: one line per paragraph,
 * mentions and emoji in the wire format that pasting turns back into them.
 * ProseMirror's default puts a blank line between paragraphs, so copying two
 * lines and pasting them back gave three.
 */
export function clipboardText(slice: Slice): string {
  return serializeFragment(slice.content as Fragment);
}
