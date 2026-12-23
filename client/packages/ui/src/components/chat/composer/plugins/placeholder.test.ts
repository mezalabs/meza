import { EditorState } from 'prosemirror-state';
import type { DecorationSet } from 'prosemirror-view';
import { describe, expect, it } from 'vitest';
import { composerSchema } from '../schema.ts';
import { deserializeText } from '../serialize.ts';
import { PLACEHOLDER_CLASS, placeholderPlugin } from './placeholder.ts';

/** Each decoration's span and the attributes it puts on the node. */
function decorations(text: string, placeholder = 'Message #general') {
  const plugin = placeholderPlugin({ current: placeholder });
  const state = EditorState.create({
    doc: deserializeText(text, composerSchema),
    plugins: [plugin],
  });
  const set = plugin.props.decorations?.call(plugin, state) as DecorationSet;
  return set.find().map((d) => ({
    from: d.from,
    to: d.to,
    attrs: (d as unknown as { type: { attrs?: object } }).type.attrs,
  }));
}

describe('placeholderPlugin', () => {
  it('marks the empty paragraph itself, with nothing put inside it', () => {
    // A node decoration spans the paragraph. A widget (from === to) would put
    // a contenteditable=false element at the caret, where Chromium won't let
    // an Android keyboard type.
    expect(decorations('', 'Type a reply…')).toEqual([
      {
        from: 0,
        to: 2,
        attrs: {
          class: PLACEHOLDER_CLASS,
          'data-placeholder': 'Type a reply…',
        },
      },
    ]);
  });

  it('goes once there is text, or more than one line', () => {
    expect(decorations('hi')).toHaveLength(0);
    expect(decorations('\n')).toHaveLength(0);
  });
});
