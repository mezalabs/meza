import type { Locator } from '@playwright/test';

/**
 * Something to drag in from "the desktop". Playwright can't drive an OS
 * drag, so these build a DataTransfer in the page and dispatch the drag
 * events a real one fires, on the element under the pointer.
 */
export type DragItem =
  | { file: string; type?: string; text?: string; base64?: string }
  /** A file this many bytes long (zeros), for the size limit. */
  | { file: string; bytes: number; type?: string }
  /** A folder: Chromium hands one over as a file item whose entry is a directory. */
  | { folder: string }
  /** A non-file drag: text or a link. */
  | { string: string; type: string };

type Phase = 'enter' | 'over' | 'leave' | 'drop';

async function dispatch(target: Locator, items: DragItem[], phases: Phase[]) {
  await target.evaluate(
    (el, { items, phases }) => {
      const dt = new DataTransfer();
      const folders = new Set<string>();
      for (const item of items) {
        if ('string' in item) dt.items.add(item.string, item.type);
        else if ('folder' in item) {
          folders.add(item.folder);
          dt.items.add(new File([], item.folder));
        } else if ('bytes' in item) {
          dt.items.add(
            new File([new Uint8Array(item.bytes)], item.file, {
              type: item.type ?? 'application/octet-stream',
            }),
          );
        } else {
          const body = item.base64
            ? Uint8Array.from(atob(item.base64), (c) => c.charCodeAt(0))
            : (item.text ?? '');
          dt.items.add(
            new File([body], item.file, { type: item.type ?? 'text/plain' }),
          );
        }
      }
      const proto = DataTransferItem.prototype as DataTransferItem & {
        webkitGetAsEntry(): FileSystemEntry | null;
      };
      const original = proto.webkitGetAsEntry;
      if (folders.size > 0)
        proto.webkitGetAsEntry = function (this: DataTransferItem) {
          const f = this.getAsFile();
          if (f && folders.has(f.name))
            return { isDirectory: true } as FileSystemEntry;
          return original.call(this);
        };
      const rect = el.getBoundingClientRect();
      const init = {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
      const name = {
        enter: 'dragenter',
        over: 'dragover',
        leave: 'dragleave',
        drop: 'drop',
      } as const;
      try {
        for (const phase of phases)
          el.dispatchEvent(new DragEvent(name[phase], init));
      } finally {
        proto.webkitGetAsEntry = original;
      }
    },
    { items, phases },
  );
}

/** Drag `items` over `target` and hold them there. */
export function dragOver(target: Locator, items: DragItem[]) {
  return dispatch(target, items, ['enter', 'over']);
}

/** Drag `items` off `target` again, without dropping. */
export function dragAway(target: Locator, items: DragItem[]) {
  return dispatch(target, items, ['leave']);
}

/** Drag `items` onto `target` and drop them. */
export function dropOn(target: Locator, items: DragItem[]) {
  return dispatch(target, items, ['enter', 'over', 'drop']);
}

/** An 8×8 red PNG, for an image that must decode on the other side. */
export const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';
