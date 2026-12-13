import { useDeveloperMode } from '../../stores/developerMode.ts';
import { Switch } from '../shared/Switch.tsx';

export function AdvancedSection() {
  const enabled = useDeveloperMode((s) => s.enabled);
  const setEnabled = useDeveloperMode((s) => s.setEnabled);

  return (
    <div className="max-w-md space-y-6">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-text-subtle">
        Advanced
      </h2>

      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <label
            htmlFor="settings-developer-mode"
            className="block text-sm font-medium text-text"
          >
            Developer mode
          </label>
          <p
            id="settings-developer-mode-hint"
            className="text-sm text-text-muted"
          >
            Adds Copy ID to the menus of users, servers, channels and messages,
            for bots, webhooks and bug reports. Only on this device.
          </p>
        </div>
        <Switch
          id="settings-developer-mode"
          checked={enabled}
          onChange={setEnabled}
          aria-describedby="settings-developer-mode-hint"
        />
      </div>
    </div>
  );
}
