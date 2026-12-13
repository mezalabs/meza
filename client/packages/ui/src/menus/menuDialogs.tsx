import { Fragment, type ReactNode } from 'react';
import { create } from 'zustand';

/**
 * Dialogs a menu action opens (kick, ban, delete...). A menu body unmounts
 * when its menu closes, so the dialog lives here instead, in a host mounted
 * once by the shell.
 */
interface MenuDialogState {
  open: { key: number; render: (close: () => void) => ReactNode }[];
}

const useMenuDialogs = create<MenuDialogState>()(() => ({ open: [] }));
let nextKey = 0;

/** Show a dialog; `render` gets a close function for its onOpenChange. */
export function openMenuDialog(render: (close: () => void) => ReactNode) {
  const key = nextKey++;
  useMenuDialogs.setState((s) => ({ open: [...s.open, { key, render }] }));
}

function closeMenuDialog(key: number) {
  useMenuDialogs.setState((s) => ({
    open: s.open.filter((d) => d.key !== key),
  }));
}

export function MenuDialogHost() {
  const open = useMenuDialogs((s) => s.open);
  return (
    <>
      {open.map((d) => (
        <Fragment key={d.key}>
          {d.render(() => closeMenuDialog(d.key))}
        </Fragment>
      ))}
    </>
  );
}
