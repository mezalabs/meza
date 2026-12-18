import { getServer, updateServer, useServerStore } from '@meza/core';
import { useEffect, useState } from 'react';
import {
  Callout,
  SettingsPage,
  SwitchRow,
  useInstantSave,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

interface DefaultPrivacySectionProps {
  serverId: string;
}

export function DefaultPrivacySection({
  serverId,
}: DefaultPrivacySectionProps) {
  const server = useServerStore((s) => s.servers[serverId]);
  const [enabled, setEnabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const save = useInstantSave();

  useEffect(() => {
    getServer(serverId);
  }, [serverId]);

  useEffect(() => {
    if (server) setEnabled(server.defaultChannelPrivacy);
  }, [server]);

  async function handleChange(next: boolean) {
    setEnabled(next);
    setSaving(true);
    const ok = await save(
      () => updateServer(serverId, { defaultChannelPrivacy: next }),
      (err) => settingsErrorMessage(err, 'Couldn’t save. Try again.'),
    );
    if (!ok) setEnabled(!next);
    setSaving(false);
  }

  if (!server) {
    return <p className="text-sm text-text-muted">Loading…</p>;
  }

  return (
    <SettingsPage
      title="Channel Defaults"
      description="Settings that apply when someone creates a new channel."
    >
      <SwitchRow
        label="Make New Channels Private"
        description="Private channels are invite-only: only members and roles you add can see them. Existing channels don’t change."
        checked={enabled}
        onChange={handleChange}
        disabled={saving}
      />
      <Callout tone="info">
        Every channel is end-to-end encrypted, public or private. Private only
        changes who can see and join the channel.
      </Callout>
    </SettingsPage>
  );
}
