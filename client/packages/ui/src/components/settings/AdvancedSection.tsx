import { useDeveloperMode } from '../../stores/developerMode.ts';
import { SettingsPage, SwitchRow } from './SettingsPrimitives.tsx';

export function AdvancedSection() {
  const enabled = useDeveloperMode((s) => s.enabled);
  const setEnabled = useDeveloperMode((s) => s.setEnabled);

  return (
    <SettingsPage
      title="Advanced"
      description="Changes save as soon as you make them, and only apply on this device."
    >
      <SwitchRow
        id="settings-developer-mode"
        label="Developer mode"
        description="Adds Copy ID to the menus of users, servers, channels and messages, for bots, webhooks and bug reports."
        checked={enabled}
        onChange={setEnabled}
      />
    </SettingsPage>
  );
}
