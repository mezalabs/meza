import {
  updateChannel,
  useChannelGroupStore,
  useChannelStore,
} from '@meza/core';
import { useEffect, useMemo, useState } from 'react';
import {
  CharCounter,
  inputClass,
  SettingsGroup,
  SettingsNotice,
  SettingsPage,
  useSettingsStatus,
  useUnsavedChanges,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

interface ChannelOverviewSectionProps {
  serverId: string;
  channelId: string;
}

const SLOW_MODE_OPTIONS = [
  { label: 'Off', value: null },
  { label: '5 seconds', value: 5 },
  { label: '10 seconds', value: 10 },
  { label: '15 seconds', value: 15 },
  { label: '30 seconds', value: 30 },
  { label: '1 minute', value: 60 },
  { label: '2 minutes', value: 120 },
  { label: '5 minutes', value: 300 },
  { label: '10 minutes', value: 600 },
  { label: '15 minutes', value: 900 },
  { label: '30 minutes', value: 1800 },
  { label: '1 hour', value: 3600 },
  { label: '2 hours', value: 7200 },
  { label: '6 hours', value: 21600 },
  { label: 'Read-only (no one can post)', value: 0 },
] as const;

const NAME_MAX = 100;
const TOPIC_MAX = 1024;
const CW_MAX = 256;

export function ChannelOverviewSection({
  serverId,
  channelId,
}: ChannelOverviewSectionProps) {
  const channels = useChannelStore((s) => s.byServer[serverId]);
  const channel = useMemo(
    () => channels?.find((c) => c.id === channelId),
    [channels, channelId],
  );
  const groups = useChannelGroupStore((s) => s.byServer[serverId] ?? []);
  const status = useSettingsStatus();

  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [contentWarning, setContentWarning] = useState('');
  const [slowMode, setSlowMode] = useState<number | null>(null);
  const [channelGroupId, setChannelGroupId] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function resetForm() {
    if (!channel) return;
    setName(channel.name);
    setTopic(channel.topic);
    setContentWarning(channel.contentWarning ?? '');
    setSlowMode(
      channel.slowModeSeconds === undefined ? null : channel.slowModeSeconds,
    );
    setChannelGroupId(channel.channelGroupId ?? '');
    setError(null);
  }

  // Sync form state from channel data.
  useEffect(resetForm, [channel]);

  const isDirty =
    !!channel &&
    (name !== channel.name ||
      topic !== channel.topic ||
      contentWarning !== (channel.contentWarning ?? '') ||
      slowMode !==
        (channel.slowModeSeconds === undefined
          ? null
          : channel.slowModeSeconds) ||
      channelGroupId !== (channel.channelGroupId ?? ''));

  const nameValid = name.trim().length >= 1 && name.trim().length <= NAME_MAX;
  const topicValid = topic.length <= TOPIC_MAX;
  const cwValid = contentWarning.length <= CW_MAX;
  const canSave = nameValid && topicValid && cwValid;

  async function handleSave() {
    if (!canSave) return;
    setIsSaving(true);
    setError(null);
    try {
      await updateChannel(channelId, {
        name: name.trim(),
        topic,
        contentWarning: contentWarning.trim(),
        slowModeSeconds: slowMode ?? undefined,
        channelGroupId: channelGroupId || undefined,
      });
      status.saved();
    } catch (err) {
      setError(settingsErrorMessage(err, "Couldn't save the channel."));
    } finally {
      setIsSaving(false);
    }
  }

  useUnsavedChanges({
    dirty: isDirty,
    saving: isSaving,
    canSave,
    error,
    onSave: () => void handleSave(),
    onReset: resetForm,
  });

  if (!channel) {
    return <SettingsNotice>This channel no longer exists.</SettingsNotice>;
  }

  return (
    <SettingsPage
      title="Overview"
      description="The channel's name, topic and posting rules."
    >
      <SettingsGroup>
        <div className="space-y-1.5">
          <label
            htmlFor="channel-name"
            className="block text-sm font-medium text-text"
          >
            Channel name
          </label>
          <input
            id="channel-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={NAME_MAX}
            className={inputClass}
            placeholder="channel-name"
            aria-invalid={!nameValid}
          />
          {!nameValid ? (
            <p className="text-xs text-error">A channel needs a name.</p>
          ) : (
            <CharCounter length={name.length} max={NAME_MAX} />
          )}
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="channel-topic"
            className="block text-sm font-medium text-text"
          >
            Topic
          </label>
          <textarea
            id="channel-topic"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            maxLength={TOPIC_MAX}
            rows={3}
            className={`${inputClass} resize-y`}
            placeholder="What's this channel about?"
          />
          <CharCounter length={topic.length} max={TOPIC_MAX} />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="channel-group"
            className="block text-sm font-medium text-text"
          >
            Category
          </label>
          <select
            id="channel-group"
            value={channelGroupId}
            onChange={(e) => setChannelGroupId(e.target.value)}
            className={inputClass}
          >
            <option value="">No category</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          {channelGroupId !== (channel.channelGroupId ?? '') &&
            channelGroupId !== '' && (
              <p className="text-xs text-text-muted">
                The new category's permissions will apply to this channel too.
              </p>
            )}
        </div>
      </SettingsGroup>

      <SettingsGroup title="Posting">
        <div className="space-y-1.5">
          <label
            htmlFor="slow-mode"
            className="block text-sm font-medium text-text"
          >
            Slow mode
          </label>
          <select
            id="slow-mode"
            value={slowMode === null ? 'off' : String(slowMode)}
            onChange={(e) => {
              setSlowMode(
                e.target.value === 'off' ? null : Number(e.target.value),
              );
            }}
            className={inputClass}
            aria-describedby="slow-mode-hint"
          >
            {SLOW_MODE_OPTIONS.map((opt) => (
              <option
                key={opt.label}
                value={opt.value === null ? 'off' : String(opt.value)}
              >
                {opt.label}
              </option>
            ))}
          </select>
          <p id="slow-mode-hint" className="text-xs text-text-muted">
            How long members wait between messages.
          </p>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="content-warning"
            className="block text-sm font-medium text-text"
          >
            Content warning
          </label>
          <input
            id="content-warning"
            type="text"
            value={contentWarning}
            onChange={(e) => setContentWarning(e.target.value)}
            maxLength={CW_MAX}
            className={inputClass}
            placeholder="e.g. NSFW, spoilers for Season 3, graphic imagery"
            aria-describedby="content-warning-hint"
          />
          <p id="content-warning-hint" className="text-xs text-text-muted">
            {contentWarning.trim().length > 0
              ? 'Members see this warning and confirm before they open the channel.'
              : 'Leave empty for no warning.'}
          </p>
          <CharCounter length={contentWarning.length} max={CW_MAX} />
        </div>
      </SettingsGroup>

      <SettingsGroup title="Who can see this channel">
        <p className="text-sm text-text">
          {channel.isPrivate
            ? 'Private: only people who are added can see it.'
            : 'Public: everyone in the server can see it.'}
        </p>
        <p className="text-xs text-text-muted">
          Every channel is end-to-end encrypted, public or private. Visibility
          is chosen when the channel is created and can't be changed later.
        </p>
      </SettingsGroup>
    </SettingsPage>
  );
}
