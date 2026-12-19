import { EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import {
  clipboardText,
  decidePaste,
  insertWireText,
  normalizeNewlines,
  pastedSlice,
  planPaste,
} from './clipboard.ts';
import { composerSchema } from './schema.ts';
import { deserializeText, serializeDoc } from './serialize.ts';

const USER = 'AAAAAAAAAAAAAAAAAAAAAAAAAA';

/** A composer holding `text`, the cursor at `at` (a text offset into it). */
function stateWith(text: string, at: number, to = at): EditorState {
  const doc = deserializeText(text, composerSchema);
  // Offsets count `\n` as one character; each paragraph boundary is two
  // positions (close + open), plus one for the first opening.
  const pos = (offset: number) => {
    const before = text.slice(0, offset);
    const breaks = before.split('\n').length - 1;
    return offset + 1 + breaks;
  };
  return EditorState.create({
    doc,
    selection: TextSelection.create(doc, pos(at), pos(to)),
  });
}

function paste(state: EditorState, text: string, max = 4000) {
  const plan = planPaste(state, text, max);
  if (!plan.ok) throw new Error(`over by ${plan.overBy}`);
  return plan.tr;
}

describe('normalizeNewlines', () => {
  it('turns CRLF and lone CR into LF', () => {
    expect(normalizeNewlines('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
  });
});

describe('insertWireText', () => {
  it('inserts a custom emoji as a node, with the cursor after it', () => {
    const state = stateWith('abcd', 2);
    const tr = insertWireText(state, '<:wave:e1>', 3, 3);
    expect(serializeDoc(tr.doc)).toBe('ab<:wave:e1>cd');
    expect(tr.doc.firstChild?.child(1).type.name).toBe('customEmoji');
    expect(tr.selection.from).toBe(4);
  });

  it('replaces a selection without selecting the new text', () => {
    const state = stateWith('hello world', 0, 5);
    const tr = insertWireText(state, '👋', 1, 6);
    expect(serializeDoc(tr.doc)).toBe('👋 world');
    expect([tr.selection.from, tr.selection.to]).toEqual([3, 3]);
  });

  it('replaces the range', () => {
    const tr = insertWireText(stateWith('a:wa b', 4), '👋', 2, 5);
    expect(serializeDoc(tr.doc)).toBe('a👋 b');
    expect(tr.selection.from).toBe(4);
  });
});

describe('planPaste', () => {
  it('pastes one line at the cursor', () => {
    const tr = paste(stateWith('abcd', 2), 'XY');
    expect(serializeDoc(tr.doc)).toBe('abXYcd');
  });

  it('pastes into an empty composer without blank lines around it', () => {
    const tr = paste(stateWith('', 0), 'one\ntwo');
    expect(serializeDoc(tr.doc)).toBe('one\ntwo');
  });

  it('splits the line at the cursor, as typing would', () => {
    // Before: the lines went in as whole paragraphs, giving ab / x / y / cd.
    const tr = paste(stateWith('abcd', 2), 'x\ny');
    expect(serializeDoc(tr.doc)).toBe('abx\nycd');
  });

  it('replaces the selection', () => {
    const tr = paste(stateWith('hello world', 6, 11), 'there');
    expect(serializeDoc(tr.doc)).toBe('hello there');
  });

  it('leaves the cursor after the pasted text', () => {
    const tr = paste(stateWith('abcd', 2), 'x\ny');
    const { $from } = tr.selection;
    expect($from.parent.textContent).toBe('ycd');
    expect($from.parentOffset).toBe(1);
  });

  it('reads Windows line endings as line breaks', () => {
    const tr = paste(stateWith('', 0), 'one\r\ntwo\r\n');
    expect(serializeDoc(tr.doc)).toBe('one\ntwo\n');
  });

  it('turns wire tokens back into mentions', () => {
    const tr = paste(stateWith('', 0), `hi <@${USER}>`);
    let mentions = 0;
    tr.doc.descendants((n) => {
      if (n.type.name === 'mention') mentions++;
    });
    expect(mentions).toBe(1);
  });

  it('reports how far over the limit a long paste is', () => {
    const plan = planPaste(stateWith('abc', 3), 'x'.repeat(10), 8);
    expect(plan).toEqual({ ok: false, overBy: 5 });
  });

  it('allows a paste that lands exactly on the limit', () => {
    expect(planPaste(stateWith('abc', 3), 'xxxxx', 8).ok).toBe(true);
  });

  it('counts the text a paste replaces as freed', () => {
    const plan = planPaste(stateWith('abcdefgh', 0, 8), 'xxxxxxxx', 8);
    expect(plan.ok).toBe(true);
  });
});

describe('clipboardText', () => {
  it('puts one line break between paragraphs, not a blank line', () => {
    const doc = deserializeText('one\ntwo\n\nfour', composerSchema);
    const slice = doc.slice(0, doc.content.size);
    expect(clipboardText(slice)).toBe('one\ntwo\n\nfour');
  });

  it('copies part of a line', () => {
    const doc = deserializeText('hello world', composerSchema);
    expect(clipboardText(doc.slice(1, 6))).toBe('hello');
  });

  it('copies mentions as wire tokens, so pasting restores them', () => {
    const doc = deserializeText(`hi <@${USER}> there`, composerSchema);
    expect(clipboardText(doc.slice(0, doc.content.size))).toBe(
      `hi <@${USER}> there`,
    );
  });

  it('copies a selected mention on its own', () => {
    const doc = deserializeText(`<@${USER}>`, composerSchema);
    const sel = NodeSelection.create(doc, 1);
    expect(clipboardText(sel.content())).toBe(`<@${USER}>`);
  });

  it('round-trips through paste unchanged', () => {
    const text = `a\nb <@${USER}>\n\nc`;
    const doc = deserializeText(text, composerSchema);
    const copied = clipboardText(doc.slice(0, doc.content.size));
    const tr = paste(stateWith('', 0), copied);
    expect(serializeDoc(tr.doc)).toBe(text);
  });
});

describe('pastedSlice', () => {
  it('is open at both ends', () => {
    const slice = pastedSlice('a\nb', composerSchema);
    expect([slice.openStart, slice.openEnd]).toEqual([1, 1]);
  });
});

describe('decidePaste', () => {
  const ctx = { maxLength: 10, canAttach: true, maxFileBytes: 1000 };

  it('inserts a paste that fits', () => {
    const d = decidePaste(stateWith('abc', 3), 'defg', ctx);
    expect(d.kind).toBe('insert');
    if (d.kind === 'insert') expect(serializeDoc(d.tr.doc)).toBe('abcdefg');
  });

  it('inserts a paste that lands exactly on the limit', () => {
    expect(decidePaste(stateWith('abc', 3), 'x'.repeat(7), ctx).kind).toBe(
      'insert',
    );
  });

  it('attaches a paste longer than the limit as message.txt, verbatim', () => {
    const text = 'line one\r\nline two that is long';
    expect(decidePaste(stateWith('', 0), text, ctx)).toEqual({
      kind: 'attach',
      filename: 'message.txt',
      text,
    });
  });

  it('attaches a short paste that the existing text pushes over', () => {
    const state = stateWith('12345678', 8);
    const d = decidePaste(state, 'abcde', ctx);
    expect(d).toEqual({
      kind: 'attach',
      filename: 'message.txt',
      text: 'abcde',
    });
    // The decision changes nothing: the composer keeps its text.
    expect(serializeDoc(state.doc)).toBe('12345678');
  });

  it('inserts when the paste replaces enough selected text to fit', () => {
    const d = decidePaste(stateWith('12345678', 0, 8), 'x'.repeat(10), ctx);
    expect(d.kind).toBe('insert');
  });

  it('keeps the over-limit toast where attaching is not possible', () => {
    expect(
      decidePaste(stateWith('abc', 3), 'x'.repeat(12), {
        ...ctx,
        canAttach: false,
      }),
    ).toEqual({ kind: 'too-long', overBy: 5 });
  });

  it('keeps the toast for a paste bigger than an attachment may be', () => {
    // 12 characters, 24 bytes in UTF-8.
    expect(
      decidePaste(stateWith('', 0), 'éééééééééééé', {
        ...ctx,
        maxFileBytes: 20,
      }),
    ).toEqual({ kind: 'too-long', overBy: 2 });
  });
});
