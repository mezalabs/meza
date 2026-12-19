/**
 * The layout every settings surface (user, server, channel, category) uses:
 * a grouped nav and the open page on desktop; on mobile, a list of tappable
 * rows that pushes one full-screen page with a single back arrow.
 *
 * It also owns the unsaved-changes guard: pages register drafts with
 * `useUnsavedChanges`; the shell shows the save bar and asks before leaving.
 */
import {
  ArrowLeftIcon,
  CaretRightIcon,
  MagnifyingGlassIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useMobile } from '../../hooks/useMobile.ts';
import {
  ConfirmDialog,
  SettingsErrorBoundary,
  SettingsStatusProvider,
  UnsavedChangesBar,
  UnsavedChangesContext,
  type UnsavedChangesRegistration,
} from './SettingsPrimitives.tsx';
import {
  filterSections,
  groupSections,
  resolveSection,
  type SettingsSectionDef,
} from './settingsSections.ts';

const SettingsNavigateContext = createContext<(id: string) => void>(() => {});

/** Open another page of the same settings surface, e.g. a "Change" link. */
export function useSettingsNavigate() {
  return useContext(SettingsNavigateContext);
}

interface SettingsShellProps<T extends SettingsSectionDef> {
  /** Shown above the mobile list; desktop panes already have a title. */
  title: string;
  /** aria-label of the nav (also used by e2e tests). */
  navLabel: string;
  sections: readonly T[];
  /** Section to open first on desktop. */
  initialSection?: string;
  renderSection: (section: T) => ReactNode;
  /** Version, Log Out and the like, under the nav. Can `useSettingsNavigate`. */
  footer?: ReactNode;
  searchable?: boolean;
  /** Shown instead of the layout when no section is visible. */
  empty?: ReactNode;
}

export function SettingsShell<T extends SettingsSectionDef>({
  title,
  navLabel,
  sections,
  initialSection,
  renderSection,
  footer,
  searchable = false,
  empty,
}: SettingsShellProps<T>) {
  const isMobile = useMobile();
  // On a phone with nothing requested, start on the nav list.
  const [requested, setRequested] = useState<string | null>(
    initialSection ?? null,
  );
  const [query, setQuery] = useState('');

  // Unsaved-changes registry: one entry per mounted form with a draft.
  const [drafts, setDrafts] = useState<
    Record<string, UnsavedChangesRegistration>
  >({});
  const register = useCallback(
    (id: string, reg: UnsavedChangesRegistration | null) => {
      setDrafts((prev) => {
        if (!reg) {
          if (!(id in prev)) return prev;
          const { [id]: _, ...rest } = prev;
          return rest;
        }
        return { ...prev, [id]: reg };
      });
    },
    [],
  );
  const unsavedCtx = useMemo(() => ({ register }), [register]);
  const draftList = Object.values(drafts);
  const dirty = draftList.length > 0;
  // The bar acts on the page's single form-level draft, if there is one.
  const barDraft = draftList.length === 1 ? draftList[0] : undefined;

  const [pendingNav, setPendingNav] = useState<string | null | undefined>(
    undefined,
  );
  const [flash, setFlash] = useState(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  // Warn before closing the window with a draft.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const go = useCallback(
    (id: string | null) => {
      if (dirty) {
        setPendingNav(id);
        setFlash(true);
        clearTimeout(flashTimer.current);
        flashTimer.current = setTimeout(() => setFlash(false), 1200);
        return;
      }
      setRequested(id);
    },
    [dirty],
  );

  const visible = useMemo(
    () => filterSections(sections, searchable ? query : ''),
    [sections, searchable, query],
  );

  if (sections.length === 0) return <>{empty ?? null}</>;

  const active = isMobile
    ? sections.find((s) => s.id === requested)
    : resolveSection(sections, requested);

  const discardDialog = (
    <ConfirmDialog
      open={pendingNav !== undefined}
      onOpenChange={(open) => {
        if (!open) setPendingNav(undefined);
      }}
      title="Discard unsaved changes?"
      description="You changed this page but didn’t save. If you leave now, your changes are lost."
      confirmLabel="Discard changes"
      onConfirm={() => {
        for (const d of draftList) d.reset();
        setRequested(pendingNav ?? null);
        setPendingNav(undefined);
      }}
    />
  );

  const content = active ? (
    <UnsavedChangesContext.Provider value={unsavedCtx}>
      <SettingsNavigateContext.Provider value={go}>
        <SettingsStatusProvider key={active.id}>
          <SettingsErrorBoundary>{renderSection(active)}</SettingsErrorBoundary>
          {barDraft && <UnsavedChangesBar reg={barDraft} flash={flash} />}
        </SettingsStatusProvider>
      </SettingsNavigateContext.Provider>
    </UnsavedChangesContext.Provider>
  ) : null;

  const nav = (
    <SettingsNav
      navLabel={navLabel}
      title={title}
      sections={visible}
      activeId={isMobile || active?.unlisted ? undefined : active?.id}
      onSelect={go}
      mobile={isMobile}
      search={
        searchable ? (
          <SettingsSearch
            value={query}
            onChange={setQuery}
            onSubmit={() => {
              if (visible[0]) go(visible[0].id);
            }}
          />
        ) : null
      }
      noResults={searchable && query.trim() !== '' && visible.length === 0}
      footer={
        footer && (
          <SettingsNavigateContext.Provider value={go}>
            {footer}
          </SettingsNavigateContext.Provider>
        )
      }
    />
  );

  if (isMobile) {
    return (
      <div className="relative flex flex-1 min-h-0 flex-col">
        {nav}
        {active && (
          // A pushed page covers the overlay header, so there's one back arrow.
          <div className="fixed inset-0 z-[60] flex flex-col bg-bg-base safe-top safe-bottom">
            <header className="flex h-12 flex-shrink-0 items-center gap-2 border-b border-border/40 px-2">
              <button
                type="button"
                onClick={() => go(null)}
                className="p-2 text-text-muted transition-colors hover:text-text"
                aria-label="Back"
              >
                <ArrowLeftIcon size={20} aria-hidden="true" />
              </button>
              <h2 className="flex-1 truncate text-base font-semibold text-text">
                {active.label}
              </h2>
            </header>
            <div className="settings-mobile-page flex-1 overflow-y-auto p-4">
              {content}
            </div>
          </div>
        )}
        {discardDialog}
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-h-0 min-w-0">
      {nav}
      <div className="flex-1 overflow-y-auto px-8 py-6">{content}</div>
      {discardDialog}
    </div>
  );
}

function SettingsSearch({
  value,
  onChange,
  onSubmit,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
}) {
  return (
    <div className="relative mb-2">
      <MagnifyingGlassIcon
        size={14}
        className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-text-subtle"
        aria-hidden="true"
      />
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onSubmit();
          if (e.key === 'Escape' && value) {
            e.stopPropagation();
            onChange('');
          }
        }}
        placeholder="Search settings"
        aria-label="Search settings"
        className="w-full rounded-md border border-border bg-bg-surface py-1.5 pr-7 pl-8 text-sm text-text placeholder:text-text-subtle focus:border-accent focus:outline-none [&::-webkit-search-cancel-button]:hidden"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-text-subtle hover:text-text"
          aria-label="Clear search"
        >
          <XIcon size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function SettingsNav<T extends SettingsSectionDef>({
  navLabel,
  title,
  sections,
  activeId,
  onSelect,
  mobile,
  search,
  noResults,
  footer,
}: {
  navLabel: string;
  title: string;
  sections: readonly T[];
  activeId: string | undefined;
  onSelect: (id: string) => void;
  mobile: boolean;
  search: ReactNode;
  noResults: boolean;
  footer?: ReactNode;
}) {
  const regular = sections.filter((s) => !s.danger);
  const danger = sections.filter((s) => s.danger);
  const groups = groupSections(regular);

  const item = (s: T) => {
    const isActive = s.id === activeId;
    if (mobile) {
      return (
        <button
          key={s.id}
          type="button"
          onClick={() => onSelect(s.id)}
          className={`flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left text-[15px] transition-colors active:bg-bg-surface ${
            s.danger ? 'text-error' : 'text-text'
          }`}
        >
          {s.label}
          {!s.danger && (
            <CaretRightIcon
              size={16}
              className="shrink-0 text-text-subtle"
              aria-hidden="true"
            />
          )}
        </button>
      );
    }
    return (
      <button
        key={s.id}
        type="button"
        onClick={() => onSelect(s.id)}
        aria-current={isActive ? 'page' : undefined}
        className={`w-full rounded-md px-2 py-1.5 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
          s.danger
            ? isActive
              ? 'bg-error/10 text-error'
              : 'text-error hover:bg-error/10'
            : isActive
              ? 'bg-accent-subtle text-text'
              : 'text-text-muted hover:bg-bg-surface hover:text-text'
        }`}
      >
        {s.label}
      </button>
    );
  };

  if (mobile) {
    return (
      <nav
        className="flex flex-1 flex-col overflow-y-auto pb-4"
        aria-label={navLabel}
      >
        <h2 className="sr-only">{title}</h2>
        {search && <div className="px-4 pt-3">{search}</div>}
        {noResults && <NoResults />}
        {groups.map((g, i) => (
          <div key={g.group ?? i} className="mt-4">
            {g.group && (
              <h3 className="px-4 pb-1.5 text-xs font-medium text-text-subtle">
                {g.group}
              </h3>
            )}
            <div className="divide-y divide-border/40 border-y border-border/40 bg-bg-surface/40">
              {g.items.map(item)}
            </div>
          </div>
        ))}
        {danger.length > 0 && (
          <div className="mt-6 divide-y divide-border/40 border-y border-border/40 bg-bg-surface/40">
            {danger.map(item)}
          </div>
        )}
        {footer && <div className="mt-6 px-4">{footer}</div>}
      </nav>
    );
  }

  return (
    <nav
      className="flex w-52 flex-shrink-0 flex-col overflow-y-auto border-r border-border p-3"
      aria-label={navLabel}
    >
      <h2 className="sr-only">{title}</h2>
      {search}
      {noResults && <NoResults />}
      <div className="flex flex-col gap-4">
        {groups.map((g, i) => (
          <div key={g.group ?? i} className="flex flex-col gap-0.5">
            {g.group && (
              <h3 className="px-2 pb-1 text-xs font-medium text-text-subtle">
                {g.group}
              </h3>
            )}
            {g.items.map(item)}
          </div>
        ))}
      </div>
      {danger.length > 0 && (
        <div className="mt-4 flex flex-col gap-0.5 border-t border-border pt-3">
          {danger.map(item)}
        </div>
      )}
      {footer && <div className="mt-auto pt-4">{footer}</div>}
    </nav>
  );
}

function NoResults() {
  return (
    <p className="px-2 py-3 text-sm text-text-subtle">
      No settings match your search.
    </p>
  );
}
