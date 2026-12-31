import { inputClass } from './SettingsPrimitives.tsx';

/**
 * The user's own password, asked again before an action a stolen session
 * alone mustn't be able to take.
 */
export function PasswordField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm text-text">
        Your password
      </label>
      <input
        id={id}
        type="password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="current-password"
        className={inputClass}
      />
    </div>
  );
}
