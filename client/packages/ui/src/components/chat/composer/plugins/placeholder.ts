import { type EditorState, Plugin } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

/** Draws data-placeholder as the empty paragraph's ::before. */
export const PLACEHOLDER_CLASS =
  'before:pointer-events-none before:absolute before:text-text-subtle before:content-[attr(data-placeholder)]';

/**
 * The empty composer's placeholder, as its paragraph's ::before. Not a widget:
 * Chromium won't take IME text (all an Android keyboard sends) at a caret just
 * before a contenteditable=false element, where ProseMirror puts its cursor.
 */
export function placeholderPlugin(textRef: { current: string }): Plugin {
  return new Plugin({
    props: {
      decorations({ doc }: EditorState) {
        const first = doc.firstChild;
        if (doc.childCount !== 1 || !first?.isTextblock || first.content.size)
          return DecorationSet.empty;
        return DecorationSet.create(doc, [
          Decoration.node(0, first.nodeSize, {
            class: PLACEHOLDER_CLASS,
            'data-placeholder': textRef.current,
          }),
        ]);
      },
    },
  });
}
