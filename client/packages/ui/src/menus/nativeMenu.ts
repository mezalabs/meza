/**
 * When a right-click (or a long-press) belongs to the platform rather than to
 * an object's menu: in a text field, where it brings Cut / Copy / Paste and
 * spelling, and on selected text, where it brings Copy. The browser's menu
 * on the web, the desktop app's edit menu in Electron.
 */

/** Input types that take typed text, so have a text menu. */
const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
]);

export function isTextInputType(type: string): boolean {
  return TEXT_INPUT_TYPES.has(type.toLowerCase());
}

export interface NativeMenuFacts {
  /** The pointer is on a text field: an input, a textarea or an editor. */
  editable: boolean;
  /** The page's selected text, if any. */
  selectedText: string;
  /** The selection reaches the element under the pointer. */
  selectionUnderPointer: boolean;
}

export function wantsNativeMenu(f: NativeMenuFacts): boolean {
  if (f.editable) return true;
  return f.selectionUnderPointer && f.selectedText.trim() !== '';
}

/** Whether `target` is in a text field. A mention chip inside an editor counts. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element))
    return false;
  const field = target.closest(
    'input, textarea, [contenteditable]:not([contenteditable="false"])',
  );
  if (!field) return false;
  if (field instanceof HTMLInputElement) return isTextInputType(field.type);
  return true;
}

/** The facts for a contextmenu event, read from the live page. */
export function nativeMenuFacts(target: EventTarget | null): NativeMenuFacts {
  const sel = typeof window === 'undefined' ? null : window.getSelection();
  const hasSelection = !!sel && sel.rangeCount > 0 && !sel.isCollapsed;
  return {
    editable: isEditableTarget(target),
    selectedText: hasSelection ? sel.toString() : '',
    selectionUnderPointer:
      hasSelection && target instanceof Node && sel.containsNode(target, true),
  };
}
