/**
 * An on/off switch (`role="switch"`). Name it with `aria-label`,
 * `aria-labelledby`, or a `<label htmlFor={id}>` next to it.
 */
interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** `md` for a settings row's own control, `sm` inside denser rows. */
  size?: 'sm' | 'md';
  /**
   * Set when the switch sits on a `bg-bg-surface` card, where the default
   * off track would disappear into the card.
   */
  onSurface?: boolean;
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
}

const sizes = {
  sm: {
    track: 'h-5 w-9',
    knob: 'h-3.5 w-3.5',
    on: 'translate-x-4.5',
  },
  md: {
    track: 'h-6 w-11',
    knob: 'h-5 w-5',
    on: 'translate-x-5',
  },
} as const;

export function Switch({
  checked,
  onChange,
  disabled,
  size = 'md',
  onSurface,
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}: SwitchProps) {
  const s = sizes[size];
  const off = onSurface ? 'bg-bg-hover' : 'bg-bg-surface';
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex ${s.track} shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-50 ${
        checked ? 'bg-accent' : off
      }`}
    >
      <span
        className={`pointer-events-none inline-block ${s.knob} rounded-full bg-white shadow-sm transition-transform ${
          checked ? s.on : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}
