import { type Fragment, type Schema, Slice } from 'prosemirror-model';
import type { EditorState, Transaction } from 'prosemirror-state';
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

/**
 * The plain text the composer puts on the clipboard: one line per paragraph,
 * mentions and emoji in the wire format that pasting turns back into them.
 * ProseMirror's default puts a blank line between paragraphs, so copying two
 * lines and pasting them back gave three.
 */
export function clipboardText(slice: Slice): string {
  return serializeFragment(slice.content as Fragment);
}
