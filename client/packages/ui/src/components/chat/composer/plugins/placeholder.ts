import { type EditorState, Plugin } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

/** Draws data-placeholder as the empty paragraph's ::before. */
export const PLACEHOLDER_CLASS =
  'before:pointer-events-none before:absolute before:text-text-subtle before:content-[attr(data-placeholder)]';

/**
 * Shows the placeholder on an empty composer as the paragraph's ::before, not
 * as an element inside it. Chromium (145 and later at least) won't edit at a
 * caret just before a contenteditable=false element, which is where
 * ProseMirror puts its cursor next to a widget. On Android every keyboard
 * types through the IME, so the keyboard showed but nothing typed, notably
 * once the composer took focus back after a send.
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
