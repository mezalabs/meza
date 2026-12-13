import type { ContextMenuParams } from 'electron';

/** What the page's right-click was on, as far as the edit menu cares. */
export type EditMenuParams = Pick<
  ContextMenuParams,
  | 'isEditable'
  | 'selectionText'
  | 'misspelledWord'
  | 'dictionarySuggestions'
  | 'editFlags'
>;

export type EditMenuItem =
  | { kind: 'suggestion'; word: string }
  | { kind: 'add-to-dictionary'; word: string }
  | { kind: 'role'; role: 'cut' | 'copy' | 'paste' | 'selectAll' }
  | { kind: 'separator' };

/**
 * The native menu for text: spelling suggestions and Cut / Copy / Paste in a
 * text field, Copy on selected text. Empty elsewhere. The app's own menus
 * call preventDefault on their right-click, so Electron never asks for this
 * one there.
 */
export function editMenuItems(p: EditMenuParams): EditMenuItem[] {
  const out: EditMenuItem[] = [];
  if (p.isEditable && p.misspelledWord) {
    for (const word of p.dictionarySuggestions.slice(0, 5))
      out.push({ kind: 'suggestion', word });
    out.push({ kind: 'add-to-dictionary', word: p.misspelledWord });
    out.push({ kind: 'separator' });
  }
  if (p.isEditable) {
    if (p.editFlags.canCut) out.push({ kind: 'role', role: 'cut' });
    if (p.editFlags.canCopy) out.push({ kind: 'role', role: 'copy' });
    if (p.editFlags.canPaste) out.push({ kind: 'role', role: 'paste' });
    if (p.editFlags.canSelectAll) {
      out.push({ kind: 'separator' }, { kind: 'role', role: 'selectAll' });
    }
  } else if (p.selectionText.trim() !== '' && p.editFlags.canCopy) {
    out.push({ kind: 'role', role: 'copy' });
  }
  // No separator at either end.
  while (out[0]?.kind === 'separator') out.shift();
  while (out.at(-1)?.kind === 'separator') out.pop();
  return out;
}
