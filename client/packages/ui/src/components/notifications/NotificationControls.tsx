import type { NotifyLevel, NotifyScope } from '@meza/core';
import { BellSimpleSlashIcon } from '@phosphor-icons/react';
import {
  muteFor,
  savePref,
  unmute,
  useInheritedLevel,
  useOwnMuted,
  usePref,
} from './state.ts';

export const LEVELS: { value: NotifyLevel; label: string; hint: string }[] = [
  { value: 'all', label: 'All messages', hint: 'Every new message' },
  {
    value: 'mentions_only',
    label: 'Only @mentions',
    hint: 'You, a role you have, or @everyone',
  },
  { value: 'nothing', label: 'Nothing', hint: 'Unreads are still marked' },
];

export const levelLabel = (l: NotifyLevel) =>
  LEVELS.find((o) => o.value === l)?.label ?? l;

export const MUTE_DURATIONS: { label: string; short: string; ms: number }[] = [
  { label: 'For 15 minutes', short: '15 min', ms: 15 * 60_000 },
  { label: 'For 1 hour', short: '1 hour', ms: 60 * 60_000 },
  { label: 'For 3 hours', short: '3 hours', ms: 3 * 60 * 60_000 },
  { label: 'For 8 hours', short: '8 hours', ms: 8 * 60 * 60_000 },
  { label: 'For 24 hours', short: '24 hours', ms: 24 * 60 * 60_000 },
  { label: 'Until I turn it back on', short: 'Until I unmute', ms: 0 },
];

/** "Until 11:42 PM", "Until tomorrow, 9:12 AM", or "Until you unmute". */
export function formatMutedUntil(until: number | undefined): string {
  if (until === undefined) return 'Until you unmute';
  const d = new Date(until);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return `Until ${time}`;
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString())
    return `Until tomorrow, ${time}`;
  return `Until ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** Selectable list of levels; an optional first row follows the parent. */
export function LevelOptions({
  value,
  inherit,
  onChange,
}: {
  value: NotifyLevel | undefined;
  inherit?: { label: string; level: NotifyLevel };
  onChange: (level: NotifyLevel | undefined) => void;
}) {
  const rows: {
    id: string;
    level: NotifyLevel | undefined;
    label: string;
    hint: string;
  }[] = [
    ...(inherit
      ? [
          {
            id: 'inherit',
            level: undefined,
            label: inherit.label,
            hint: levelLabel(inherit.level),
          },
        ]
      : []),
    ...LEVELS.map((l) => ({ id: l.value, ...l, level: l.value })),
  ];
  return (
    <div role="radiogroup" className="flex flex-col gap-0.5">
      {rows.map((r) => {
        const checked = r.level === value;
        return (
          // biome-ignore lint/a11y/useSemanticElements: styled radio row
          <button
            key={r.id}
            type="button"
            role="radio"
            aria-checked={checked}
            onClick={() => onChange(r.level)}
            className={`flex items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors pointer-coarse:py-3 ${
              checked
                ? 'bg-bg-surface ring-1 ring-inset ring-accent/40'
                : 'hover:bg-bg-surface'
            }`}
          >
            <span
              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                checked ? 'border-accent' : 'border-text-subtle'
              }`}
            >
              {checked && <span className="h-2 w-2 rounded-full bg-accent" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm text-text">{r.label}</span>
              <span className="block text-xs text-text-muted">{r.hint}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

type MuteScope = Exclude<NotifyScope, 'global'> | 'dm';

const NOUN: Record<MuteScope, string> = {
  server: 'server',
  category: 'category',
  channel: 'channel',
  dm: 'conversation',
};

/** Mute state for one scope: duration chips, or when muted, the end time. */
export function MuteCard({
  type,
  id,
  name,
}: {
  type: MuteScope;
  id: string;
  name: string;
}) {
  const scope: NotifyScope = type === 'dm' ? 'channel' : type;
  const pref = usePref(scope, id);
  const muted = useOwnMuted(scope, id);

  return (
    <div
      className={`rounded-xl border p-3.5 ${
        muted
          ? 'border-accent/30 bg-accent-subtle'
          : 'border-border bg-bg-surface'
      }`}
    >
      <div className="flex items-center gap-3">
        <span
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
            muted ? 'bg-accent text-black' : 'bg-bg-elevated text-text-muted'
          }`}
        >
          <BellSimpleSlashIcon size={16} weight="fill" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-text">
            {muted ? `${name} is muted` : `Mute ${name}`}
          </p>
          <p className="text-xs text-text-muted">
            {muted
              ? formatMutedUntil(pref?.muteEndsAt)
              : `No notifications or unread badges from this ${NOUN[type]}, except when someone @mentions you.`}
          </p>
        </div>
        {muted && (
          <button
            type="button"
            onClick={() => unmute(scope, id)}
            className="rounded-md bg-bg-elevated px-3 py-1.5 text-sm text-text hover:bg-bg-surface pointer-coarse:py-2.5"
          >
            Unmute
          </button>
        )}
      </div>
      {!muted && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {MUTE_DURATIONS.map((d) => (
            <button
              key={d.short}
              type="button"
              aria-label={`Mute ${d.label.toLowerCase()}`}
              onClick={() => muteFor(scope, id, d.ms)}
              className="rounded-full border border-border px-2.5 py-1 text-xs text-text-muted transition-colors hover:border-accent/50 hover:text-text pointer-coarse:px-3 pointer-coarse:py-2"
            >
              {d.short}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ToggleRow({
  label,
  hint,
  checked,
  onToggle,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
      className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-bg-surface pointer-coarse:py-3"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-text">{label}</span>
        {hint && <span className="block text-xs text-text-muted">{hint}</span>}
      </span>
      <span
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-accent' : 'border border-border bg-bg-elevated'
        }`}
      >
        <span
          className={`absolute h-3.5 w-3.5 rounded-full transition-transform ${
            checked
              ? 'translate-x-[18px] bg-black'
              : 'translate-x-[3px] bg-text-muted'
          }`}
        />
      </span>
    </button>
  );
}

export function SectionLabel({ children }: { children: string }) {
  return (
    <h3 className="px-3 pb-1 pt-4 text-xs font-semibold uppercase tracking-wider text-text-subtle">
      {children}
    </h3>
  );
}

/** Mute + level for a channel or category: shared by sheets and settings. */
export function ScopeNotificationPanel({
  type,
  id,
  name,
  serverId,
  groupId,
}: {
  type: 'channel' | 'category';
  id: string;
  name: string;
  serverId: string;
  groupId?: string;
}) {
  const own = usePref(type, id)?.level || undefined;
  const inherited = useInheritedLevel(type, serverId, groupId);
  const inheritLabel =
    type === 'channel' && groupId
      ? 'Use category default'
      : 'Use server default';

  return (
    <div className="flex flex-col">
      <MuteCard type={type} id={id} name={name} />
      <SectionLabel>Notify me about</SectionLabel>
      <LevelOptions
        value={own}
        inherit={{ label: inheritLabel, level: inherited }}
        onChange={(l) => savePref(type, id, { level: l ?? '' })}
      />
    </div>
  );
}
