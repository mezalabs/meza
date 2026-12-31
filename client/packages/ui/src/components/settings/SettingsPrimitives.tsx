/**
 * Building blocks every settings page shares, so pages look and behave the
 * same: one page header, one group style, one switch, one confirm dialog, one
 * way to say "Saved" and one unsaved-changes bar.
 *
 * Save model (see SettingsShell):
 * - Switches, radios, selects and sliders save as soon as they change, and
 *   report it with `useSettingsStatus().saved()`; the page header shows it.
 * - Text and multi-field forms register with `useUnsavedChanges`; the shell
 *   shows one sticky "Unsaved changes · Reset · Save changes" bar and asks
 *   before leaving the page.
 */
import {
  CheckCircleIcon,
  InfoIcon,
  WarningCircleIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Component,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { Switch } from '../shared/Switch.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import { shouldShowCounter } from './settingsForms.ts';

// ── Save status ──

export type SaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

interface SettingsStatusApi {
  saving: () => void;
  saved: () => void;
  failed: (message: string) => void;
}

const noopStatus: SettingsStatusApi = {
  saving: () => {},
  saved: () => {},
  failed: () => {},
};

// Split so instant-apply controls (which only need the api) don't re-render
// the whole page on every saving → saved → idle transition.
const SettingsStatusApiContext = createContext<SettingsStatusApi>(noopStatus);
const SettingsStatusValueContext = createContext<SaveStatus>({ kind: 'idle' });

/** Holds the save status of the page that's open. Reset with `key`. */
export function SettingsStatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SaveStatus>({ kind: 'idle' });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [api] = useState<SettingsStatusApi>(() => ({
    saving: () => {
      clearTimeout(timer.current);
      setStatus({ kind: 'saving' });
    },
    saved: () => {
      clearTimeout(timer.current);
      setStatus({ kind: 'saved' });
      timer.current = setTimeout(() => setStatus({ kind: 'idle' }), 2500);
    },
    failed: (message) => {
      clearTimeout(timer.current);
      setStatus({ kind: 'error', message });
    },
  }));
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <SettingsStatusApiContext.Provider value={api}>
      <SettingsStatusValueContext.Provider value={status}>
        {children}
      </SettingsStatusValueContext.Provider>
    </SettingsStatusApiContext.Provider>
  );
}

/** Report saves of instant-apply controls to the page header. */
export function useSettingsStatus(): SettingsStatusApi {
  return useContext(SettingsStatusApiContext);
}

/**
 * Run an instant-apply save and report it: "Saving…", then "Saved" or the
 * error. Rethrows nothing; returns whether it worked.
 */
export function useInstantSave() {
  const status = useSettingsStatus();
  return async (
    run: () => Promise<unknown>,
    errorText: (e: unknown) => string,
  ) => {
    status.saving();
    try {
      await run();
      status.saved();
      return true;
    } catch (err) {
      status.failed(errorText(err));
      return false;
    }
  };
}

function SaveStatusText() {
  const status = useContext(SettingsStatusValueContext);
  if (status.kind === 'idle') return null;
  if (status.kind === 'saving') {
    return (
      <output className="text-xs text-text-subtle" aria-live="polite">
        Saving…
      </output>
    );
  }
  if (status.kind === 'saved') {
    return (
      <output
        className="flex items-center gap-1 text-xs text-success"
        aria-live="polite"
      >
        <CheckCircleIcon size={14} weight="fill" aria-hidden="true" />
        Saved
      </output>
    );
  }
  return (
    <output
      className="flex items-center gap-1 text-xs text-error"
      aria-live="assertive"
    >
      <WarningCircleIcon size={14} weight="fill" aria-hidden="true" />
      {status.message}
    </output>
  );
}

// ── Page and groups ──

/** A centered message instead of settings: loading, gone, or not allowed. */
export function SettingsNotice({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <p className="max-w-sm text-center text-sm text-text-muted">{children}</p>
    </div>
  );
}

export function SettingsPage({
  title,
  description,
  actions,
  children,
  wide = false,
}: {
  title: string;
  description?: ReactNode;
  /** Buttons at the right of the title, e.g. "Create role". */
  actions?: ReactNode;
  children: ReactNode;
  /** Lists and tables that benefit from more width. */
  wide?: boolean;
}) {
  return (
    <div className={`${wide ? 'max-w-3xl' : 'max-w-2xl'} space-y-8 pb-4`}>
      <header className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-center gap-3">
            <h2 className="text-lg font-semibold text-text">{title}</h2>
            <SaveStatusText />
          </div>
          {actions && (
            <div className="flex shrink-0 items-center gap-2">{actions}</div>
          )}
        </div>
        {description && (
          <p className="max-w-prose text-sm text-text-muted">{description}</p>
        )}
      </header>
      {children}
    </div>
  );
}

export function SettingsGroup({
  title,
  description,
  children,
  id,
}: {
  title?: string;
  description?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  const headingId = useId();
  return (
    <section
      id={id}
      className="space-y-3"
      aria-labelledby={title ? headingId : undefined}
    >
      {(title || description) && (
        <div className="space-y-0.5">
          {title && (
            <h3 id={headingId} className="text-sm font-semibold text-text">
              {title}
            </h3>
          )}
          {description && (
            <p className="text-xs text-text-muted">{description}</p>
          )}
        </div>
      )}
      {children}
    </section>
  );
}

// ── Controls ──

/** A label and description on the left, a switch on the right. */
export function SwitchRow({
  id,
  label,
  description,
  checked,
  onChange,
  disabled,
  trailing,
}: {
  id?: string;
  label: string;
  description?: ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Extra control before the switch, e.g. a Preview button. */
  trailing?: ReactNode;
}) {
  const autoId = useId();
  const switchId = id ?? autoId;
  const labelId = `${switchId}-label`;
  const descId = `${switchId}-desc`;
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <label
          id={labelId}
          htmlFor={switchId}
          className="block cursor-pointer text-sm text-text"
        >
          {label}
        </label>
        {description && (
          <p id={descId} className="text-xs text-text-muted">
            {description}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {trailing}
        <Switch
          id={switchId}
          checked={checked}
          onChange={onChange}
          disabled={disabled}
          aria-labelledby={labelId}
          aria-describedby={description ? descId : undefined}
        />
      </div>
    </div>
  );
}

/** A radio choice drawn as a selectable card. */
export function RadioCard({
  name,
  value,
  checked,
  onChange,
  label,
  description,
  badge,
  disabled,
}: {
  name: string;
  value: string;
  checked: boolean;
  onChange: (value: string) => void;
  label: string;
  description?: ReactNode;
  badge?: string;
  disabled?: boolean;
}) {
  return (
    <label
      className={`flex cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
        checked
          ? 'border-accent bg-accent-subtle'
          : 'border-border hover:border-border-hover'
      } ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={() => onChange(value)}
        className="mt-0.5 accent-accent"
      />
      <span className="min-w-0">
        <span className="flex items-center gap-2 text-sm font-medium text-text">
          {label}
          {badge && (
            <span className="rounded bg-bg-surface px-1.5 py-0.5 text-[11px] font-normal text-text-muted">
              {badge}
            </span>
          )}
        </span>
        {description && (
          <span className="block text-xs text-text-muted">{description}</span>
        )}
      </span>
    </label>
  );
}

/** "12/100", shown only once the text is near the limit. */
export function CharCounter({ length, max }: { length: number; max: number }) {
  if (!shouldShowCounter(length, max)) return null;
  return (
    <p
      className={`text-xs tabular-nums ${length > max ? 'text-error' : 'text-text-subtle'}`}
    >
      {length}/{max}
    </p>
  );
}

const CALLOUT_STYLES = {
  info: {
    box: 'border-border bg-bg-surface',
    icon: 'text-text-muted',
    Icon: InfoIcon,
  },
  warning: {
    box: 'border-warning/30 bg-warning/5',
    icon: 'text-warning',
    Icon: WarningIcon,
  },
  danger: {
    box: 'border-error/30 bg-error/5',
    icon: 'text-error',
    Icon: WarningCircleIcon,
  },
} as const;

export function Callout({
  tone = 'info',
  title,
  children,
  action,
}: {
  tone?: keyof typeof CALLOUT_STYLES;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const s = CALLOUT_STYLES[tone];
  return (
    <div
      className={`flex items-start gap-3 rounded-md border px-3.5 py-3 ${s.box}`}
      role={tone === 'danger' ? 'alert' : undefined}
    >
      <s.Icon
        size={18}
        weight="fill"
        className={`mt-0.5 shrink-0 ${s.icon}`}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        {title && <p className="text-sm font-medium text-text">{title}</p>}
        {children && <div className="text-xs text-text-muted">{children}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

// ── Buttons ──

const BUTTON_BASE =
  'inline-flex items-center justify-center gap-1.5 rounded-md text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50';

export const buttonStyles = {
  primary: `${BUTTON_BASE} bg-accent px-4 py-2 text-black hover:bg-accent-hover`,
  secondary: `${BUTTON_BASE} border border-border bg-bg-surface px-4 py-2 text-text hover:bg-bg-elevated`,
  ghost: `${BUTTON_BASE} px-3 py-1.5 text-text-muted hover:bg-bg-surface hover:text-text`,
  danger: `${BUTTON_BASE} bg-error px-4 py-2 text-white hover:bg-error/85`,
  dangerGhost: `${BUTTON_BASE} px-3 py-1.5 text-error hover:bg-error/10`,
  small: 'px-2.5 py-1 text-xs',
} as const;

/** Text inputs and selects. */
export const inputClass =
  'w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text placeholder:text-text-subtle focus:border-accent focus:outline-none';

// ── Confirm dialog ──

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  tone = 'danger',
  onConfirm,
  children,
  errorFallback,
  confirmDisabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  /** Name the action: "Delete role", not "OK". */
  confirmLabel: string;
  tone?: 'danger' | 'primary';
  /**
   * Run the action. Resolve to close the dialog; reject with a message to
   * keep it open and show the error.
   */
  onConfirm: () => Promise<void> | void;
  /** Extra content, e.g. a type-to-confirm field. */
  children?: ReactNode;
  /**
   * Show `settingsErrorMessage(err, errorFallback)` when `onConfirm` throws,
   * so callers can pass the raw API call.
   */
  errorFallback?: string;
  /** Hold the confirm button until `children` are filled in. */
  confirmDisabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (err) {
      setError(
        errorFallback
          ? settingsErrorMessage(err, errorFallback)
          : err instanceof Error && err.message
            ? err.message
            : 'Something went wrong. Try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/60" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-[70] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl bg-bg-elevated p-6 shadow-lg animate-scale-in"
          onEscapeKeyDown={(e) => {
            if (busy) e.preventDefault();
          }}
        >
          <Dialog.Title className="text-lg font-semibold text-text">
            {title}
          </Dialog.Title>
          {description ? (
            <Dialog.Description asChild>
              <div className="mt-2 space-y-2 text-sm text-text-muted">
                {description}
              </div>
            </Dialog.Description>
          ) : (
            <Dialog.Description className="sr-only">{title}</Dialog.Description>
          )}
          {children && <div className="mt-4">{children}</div>}
          {error && (
            <p className="mt-3 text-sm text-error" role="alert">
              {error}
            </p>
          )}
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={busy}
                className={buttonStyles.secondary}
              >
                Cancel
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={busy || confirmDisabled}
              onClick={handleConfirm}
              className={
                tone === 'danger' ? buttonStyles.danger : buttonStyles.primary
              }
            >
              {busy ? 'Working…' : confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ── Unsaved changes ──

export interface UnsavedChangesRegistration {
  saving: boolean;
  canSave: boolean;
  error: string | null;
  save: () => void;
  reset: () => void;
}

export const UnsavedChangesContext = createContext<{
  register: (id: string, reg: UnsavedChangesRegistration | null) => void;
} | null>(null);

/**
 * Register a form's draft with the settings shell, which then shows the
 * unsaved-changes bar and asks before the user leaves the page.
 */
export function useUnsavedChanges(reg: {
  dirty: boolean;
  saving?: boolean;
  canSave?: boolean;
  error?: string | null;
  onSave: () => void;
  onReset: () => void;
}) {
  const ctx = useContext(UnsavedChangesContext);
  const id = useId();
  const latest = useRef(reg);
  latest.current = reg;
  const { dirty, saving = false, canSave = true, error = null } = reg;
  useEffect(() => {
    if (!ctx) return;
    ctx.register(
      id,
      dirty
        ? {
            saving,
            canSave,
            error,
            save: () => latest.current.onSave(),
            reset: () => latest.current.onReset(),
          }
        : null,
    );
  }, [ctx, id, dirty, saving, canSave, error]);
  useEffect(() => () => ctx?.register(id, null), [ctx, id]);
}

export function UnsavedChangesBar({
  reg,
  flash,
}: {
  reg: UnsavedChangesRegistration;
  flash: boolean;
}) {
  return (
    <div className="sticky bottom-0 z-10 pt-4 pb-1">
      <section
        className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-bg-elevated px-4 py-3 shadow-lg transition-colors ${
          flash ? 'border-warning' : 'border-border'
        }`}
        aria-label="Unsaved changes"
      >
        <p className="text-sm text-text">
          {reg.error ? (
            <span className="text-error">{reg.error}</span>
          ) : (
            'You have unsaved changes.'
          )}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={reg.reset}
            disabled={reg.saving}
            className={buttonStyles.ghost}
          >
            Reset
          </button>
          <button
            type="button"
            onClick={reg.save}
            disabled={reg.saving || !reg.canSave}
            className={buttonStyles.primary}
          >
            {reg.saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </section>
    </div>
  );
}

// ── Error boundary ──

/**
 * Keeps one broken settings page from blanking the whole app: shows a
 * message and a retry instead.
 */
export class SettingsErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[settings] page crashed:', error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="max-w-md space-y-3">
        <Callout tone="danger" title="This page couldn’t be shown">
          Something went wrong while loading these settings. Your other settings
          aren’t affected.
        </Callout>
        <button
          type="button"
          className={buttonStyles.secondary}
          onClick={() => this.setState({ error: null })}
        >
          Try again
        </button>
      </div>
    );
  }
}

/** Shown in place of a settings view when the caller's permissions didn't load. */
export function AccessFailedNotice({ onRetry }: { onRetry: () => void }) {
  return (
    <SettingsNotice>
      Couldn’t load your permissions for this server.{' '}
      <button
        type="button"
        onClick={onRetry}
        className="text-accent underline-offset-2 hover:underline"
      >
        Try again
      </button>
    </SettingsNotice>
  );
}
