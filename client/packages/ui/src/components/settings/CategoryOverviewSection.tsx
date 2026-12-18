import { updateChannelGroup, useChannelGroupStore } from '@meza/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CharCounter,
  inputClass,
  SettingsNotice,
  SettingsPage,
  useSettingsStatus,
  useUnsavedChanges,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

interface CategoryOverviewSectionProps {
  serverId: string;
  channelGroupId: string;
}

const NAME_MAX = 100;

export function CategoryOverviewSection({
  serverId,
  channelGroupId,
}: CategoryOverviewSectionProps) {
  const groups = useChannelGroupStore((s) => s.byServer[serverId]);
  const group = useMemo(
    () => groups?.find((g) => g.id === channelGroupId),
    [groups, channelGroupId],
  );
  const status = useSettingsStatus();

  const [name, setName] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastSyncedName = useRef<string | null>(null);

  // Sync the input from the store, but don't clobber unsaved local edits when
  // a remote rename arrives mid-typing. We accept a remote update only if the
  // user hasn't diverged from the last value we wrote to the input.
  useEffect(() => {
    if (!group) return;
    if (lastSyncedName.current === null || name === lastSyncedName.current) {
      setName(group.name);
      lastSyncedName.current = group.name;
    } else {
      lastSyncedName.current = group.name;
    }
  }, [group, name]);

  const trimmed = name.trim();
  const nameValid = trimmed.length >= 1 && trimmed.length <= NAME_MAX;
  const isDirty = !!group && trimmed !== group.name;

  async function handleSave() {
    if (!nameValid || !isDirty) return;
    setIsSaving(true);
    setError(null);
    try {
      await updateChannelGroup(channelGroupId, { name: trimmed });
      status.saved();
    } catch (err) {
      setError(settingsErrorMessage(err, "Couldn't save the category."));
    } finally {
      setIsSaving(false);
    }
  }

  function reset() {
    if (group) setName(group.name);
    setError(null);
  }

  useUnsavedChanges({
    dirty: isDirty,
    saving: isSaving,
    canSave: nameValid,
    error,
    onSave: () => void handleSave(),
    onReset: reset,
  });

  if (!group) {
    return <SettingsNotice>This category no longer exists.</SettingsNotice>;
  }

  return (
    <SettingsPage
      title="Overview"
      description="Categories group channels in the sidebar. Channels in a category can follow its permissions."
    >
      <div className="space-y-1.5">
        <label
          htmlFor="category-name"
          className="block text-sm font-medium text-text"
        >
          Category name
        </label>
        <input
          id="category-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSave();
          }}
          maxLength={NAME_MAX}
          className={inputClass}
          placeholder="Category name"
          aria-invalid={!nameValid}
        />
        {!nameValid ? (
          <p className="text-xs text-error">A category needs a name.</p>
        ) : (
          <CharCounter length={name.length} max={NAME_MAX} />
        )}
      </div>
    </SettingsPage>
  );
}
