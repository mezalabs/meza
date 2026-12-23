import { EditorState } from 'prosemirror-state';
import type { DecorationSet } from 'prosemirror-view';
import { describe, expect, it } from 'vitest';
import { composerSchema } from '../schema.ts';
import { deserializeText } from '../serialize.ts';
import { PLACEHOLDER_CLASS, placeholderPlugin } from './placeholder.ts';

function decorations(text: string, placeholder = 'Message #general') {
  const plugin = placeholderPlugin({ current: placeholder });
  const state = EditorState.create({
    doc: deserializeText(text, composerSchema),
    plugins: [plugin],
  });
  const set = plugin.props.decorations?.call(plugin, state) as DecorationSet;
  return set.find();
}

describe('placeholderPlugin', () => {
  it('marks the empty paragraph itself, with nothing put inside it', () => {
    const [deco, ...rest] = decorations('');
    expect(rest).toHaveLength(0);
    // A node decoration spans the paragraph. A widget (from === to) would put
    // a contenteditable=false element at the caret, where Chromium won't let
    // an Android keyboard type.
    expect(deco.from).toBe(0);
    expect(deco.to).toBeGreaterThan(deco.from);
    const attrs = (deco as unknown as { type: { attrs: object } }).type.attrs;
    expect(attrs).toEqual({
      class: PLACEHOLDER_CLASS,
      'data-placeholder': 'Message #general',
    });
  });

  it('shows the text it is given now', () => {
    const [deco] = decorations('', 'Type a reply…');
    const attrs = (deco as unknown as { type: { attrs: object } }).type.attrs;
    expect(attrs).toMatchObject({ 'data-placeholder': 'Type a reply…' });
  });

  it('goes once there is text, or more than one line', () => {
    expect(decorations('hi')).toHaveLength(0);
    expect(decorations('\n')).toHaveLength(0);
  });
});
