import { describe, expect, it } from 'vitest';
import { editMenuItems } from './editMenuItems.js';

const flags = {
  canUndo: false,
  canRedo: false,
  canCut: true,
  canCopy: true,
  canPaste: true,
  canDelete: true,
  canSelectAll: true,
  canEditRichly: false,
};

const kinds = (items: ReturnType<typeof editMenuItems>) =>
  items.map((i) =>
    i.kind === 'role'
      ? i.role
      : i.kind === 'separator'
        ? '—'
        : `${i.kind}:${i.word}`,
  );

describe('editMenuItems', () => {
  it('a text field: cut, copy, paste, select all', () => {
    expect(
      kinds(
        editMenuItems({
          isEditable: true,
          selectionText: '',
          misspelledWord: '',
          dictionarySuggestions: [],
          editFlags: flags,
        }),
      ),
    ).toEqual(['cut', 'copy', 'paste', '—', 'selectAll']);
  });

  it('a misspelling: suggestions and add, then editing', () => {
    expect(
      kinds(
        editMenuItems({
          isEditable: true,
          selectionText: '',
          misspelledWord: 'helo',
          dictionarySuggestions: [
            'hello',
            'help',
            'hero',
            'held',
            'helm',
            'hell',
          ],
          editFlags: { ...flags, canCut: false, canCopy: false },
        }),
      ),
    ).toEqual([
      'suggestion:hello',
      'suggestion:help',
      'suggestion:hero',
      'suggestion:held',
      'suggestion:helm',
      'add-to-dictionary:helo',
      '—',
      'paste',
      '—',
      'selectAll',
    ]);
  });

  it('selected text outside a field: copy only', () => {
    expect(
      kinds(
        editMenuItems({
          isEditable: false,
          selectionText: 'some words',
          misspelledWord: '',
          dictionarySuggestions: [],
          editFlags: flags,
        }),
      ),
    ).toEqual(['copy']);
  });

  it('nothing selected outside a field: no menu', () => {
    expect(
      editMenuItems({
        isEditable: false,
        selectionText: '  ',
        misspelledWord: '',
        dictionarySuggestions: [],
        editFlags: flags,
      }),
    ).toEqual([]);
  });
});
