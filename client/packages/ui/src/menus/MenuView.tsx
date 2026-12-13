import { CaretRightIcon, CheckIcon } from '@phosphor-icons/react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { createContext, type ReactNode, useContext } from 'react';
import { arrange } from './layout.ts';
import type { MenuEntry, MenuRow, MenuSurface } from './types.ts';

export const menuContentClass =
  'z-50 min-w-[200px] max-w-[320px] rounded-lg bg-bg-elevated p-1 shadow-lg animate-scale-in';
/** A menu row's classes; exported for bodies that render their own Radix items. */
export const itemClass = (danger?: boolean) =>
  `flex cursor-default items-center gap-2 rounded-md px-3 py-1.5 text-sm outline-none data-[disabled]:opacity-50 ${
    danger
      ? 'text-error data-[highlighted]:bg-error/10'
      : 'text-text data-[highlighted]:bg-accent-subtle data-[state=open]:bg-accent-subtle'
  }`;
const separatorClass = 'my-1 h-px bg-border';

export interface MenuHandlers {
  /** An action was chosen; the menu closes. */
  onSelect: (id: string) => void;
  /** A check entry was toggled; the menu stays open. */
  onCheckedChange?: (id: string, checked: boolean) => void;
  /** Renders a custom entry for the surface showing it. */
  renderCustom?: (id: string, surface: MenuSurface) => ReactNode;
}

/** Set by ObjectMenu and MoreMenu: which surface a body is rendering into. */
export const MenuSurfaceContext = createContext<{
  surface: MenuSurface;
  close: () => void;
}>({ surface: 'context', close: () => {} });

/** The surface a menu body is rendering into, and how to close it. */
export function useMenuSurface() {
  return useContext(MenuSurfaceContext);
}

export interface MenuViewProps extends MenuHandlers {
  entries: readonly MenuEntry[];
  /** The sheet's heading: what the menu is about. */
  title?: string;
  subtitle?: string;
}

/**
 * Shows a menu's entries on whatever surface the enclosing ObjectMenu or
 * MoreMenu opened. A menu body builds its entries and returns this.
 */
export function MenuView(props: MenuViewProps) {
  const { surface, close } = useMenuSurface();
  const rows = arrange(props.entries);
  if (surface === 'sheet')
    return <SheetRows {...props} rows={rows} close={close} />;
  return <PopupRows {...props} rows={rows} surface={surface} />;
}

/** Context and dropdown menus share Radix's menu core and part names. */
export function parts(surface: MenuSurface) {
  return (
    surface === 'dropdown' ? DropdownMenu : ContextMenu
  ) as typeof ContextMenu;
}

function PopupRows({
  rows,
  surface,
  onSelect,
  onCheckedChange,
  renderCustom,
}: MenuHandlers & { rows: MenuRow[]; surface: MenuSurface }) {
  const M = parts(surface);
  return (
    <>
      {rows.map((row) => {
        if (row.type === 'separator')
          return <M.Separator key={row.key} className={separatorClass} />;
        const e = row.entry;
        switch (e.kind) {
          case 'action':
            return (
              <M.Item
                key={e.id}
                className={itemClass(e.danger)}
                disabled={!!e.disabledReason}
                onSelect={() => onSelect(e.id)}
              >
                <Label text={e.label} hint={e.disabledReason ?? e.hint} />
              </M.Item>
            );
          case 'check':
            return (
              <M.CheckboxItem
                key={e.id}
                className={`${itemClass()} pl-8 relative`}
                checked={e.checked}
                disabled={!!e.disabledReason}
                // Keep the menu open to toggle several.
                onSelect={(ev) => ev.preventDefault()}
                onCheckedChange={(c) => onCheckedChange?.(e.id, c === true)}
              >
                <span className="absolute left-2.5 flex h-4 w-4 items-center justify-center">
                  <M.ItemIndicator>
                    <CheckIcon size={13} weight="bold" aria-hidden="true" />
                  </M.ItemIndicator>
                </span>
                {e.color && <Swatch color={e.color} />}
                <Label text={e.label} hint={e.disabledReason} />
              </M.CheckboxItem>
            );
          case 'submenu':
            return (
              <M.Sub key={e.id}>
                <M.SubTrigger className={itemClass()}>
                  <span className="flex-1 truncate">{e.label}</span>
                  {e.hint && (
                    <span className="text-xs text-text-subtle">{e.hint}</span>
                  )}
                  <CaretRightIcon size={12} aria-hidden="true" />
                </M.SubTrigger>
                <M.Portal>
                  <M.SubContent className={menuContentClass} sideOffset={4}>
                    <PopupRows
                      rows={arrange(e.entries)}
                      surface={surface}
                      onSelect={onSelect}
                      onCheckedChange={onCheckedChange}
                      renderCustom={renderCustom}
                    />
                  </M.SubContent>
                </M.Portal>
              </M.Sub>
            );
          default:
            return <div key={e.id}>{renderCustom?.(e.id, surface)}</div>;
        }
      })}
    </>
  );
}

function SheetRows({
  rows,
  title,
  subtitle,
  close,
  onSelect,
  onCheckedChange,
  renderCustom,
}: MenuViewProps & { rows: MenuRow[]; close: () => void }) {
  return (
    <>
      {title ? (
        <div className="mb-2 min-w-0 px-1">
          <Dialog.Title className="truncate text-base font-semibold text-text">
            {title}
          </Dialog.Title>
          {subtitle && (
            <p className="truncate text-xs text-text-muted">{subtitle}</p>
          )}
        </div>
      ) : (
        <Dialog.Title className="sr-only">Actions</Dialog.Title>
      )}
      <div role="menu" className="flex flex-col">
        {rows.map((row) =>
          row.type === 'separator' ? (
            <div key={row.key} className="my-1 border-t border-border" />
          ) : (
            <SheetEntry
              key={row.entry.id}
              entry={row.entry}
              close={close}
              onSelect={onSelect}
              onCheckedChange={onCheckedChange}
              renderCustom={renderCustom}
            />
          ),
        )}
      </div>
    </>
  );
}

const sheetItemClass = (danger?: boolean) =>
  `flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-sm active:bg-bg-surface disabled:opacity-50 ${
    danger ? 'text-error' : 'text-text'
  }`;

function SheetEntry({
  entry: e,
  close,
  onSelect,
  onCheckedChange,
  renderCustom,
}: MenuHandlers & { entry: MenuEntry; close: () => void }) {
  switch (e.kind) {
    case 'action':
      return (
        <button
          type="button"
          role="menuitem"
          className={sheetItemClass(e.danger)}
          disabled={!!e.disabledReason}
          onClick={() => {
            close();
            onSelect(e.id);
          }}
        >
          <Label text={e.label} hint={e.disabledReason ?? e.hint} />
        </button>
      );
    case 'check':
      return (
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={e.checked}
          className={sheetItemClass()}
          disabled={!!e.disabledReason}
          onClick={() => onCheckedChange?.(e.id, !e.checked)}
        >
          <span className="flex h-4 w-4 items-center justify-center text-accent">
            {e.checked && (
              <CheckIcon size={15} weight="bold" aria-hidden="true" />
            )}
          </span>
          {e.color && <Swatch color={e.color} />}
          <Label text={e.label} hint={e.disabledReason} />
        </button>
      );
    case 'submenu':
      // One level: a heading and its entries, in place.
      return (
        <section className="flex flex-col" aria-label={e.label}>
          <div className="px-3 pt-2 pb-1 text-xs font-semibold uppercase tracking-wide text-text-subtle">
            {e.label}
          </div>
          {arrange(e.entries).map((row) =>
            row.type === 'separator' ? (
              <div key={row.key} className="my-1 border-t border-border" />
            ) : (
              <SheetEntry
                key={row.entry.id}
                entry={row.entry}
                close={close}
                onSelect={onSelect}
                onCheckedChange={onCheckedChange}
                renderCustom={renderCustom}
              />
            ),
          )}
        </section>
      );
    case 'custom':
      return <div className="px-3 py-2">{renderCustom?.(e.id, 'sheet')}</div>;
  }
}

function Label({ text, hint }: { text: string; hint?: string }) {
  return hint ? (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{text}</span>
      <span className="truncate text-xs text-text-muted">{hint}</span>
    </span>
  ) : (
    <span className="min-w-0 flex-1 truncate">{text}</span>
  );
}

function Swatch({ color }: { color: string }) {
  return (
    <span
      className="inline-block h-3 w-3 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
      aria-hidden="true"
    />
  );
}
