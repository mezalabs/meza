import {
  type Channel,
  ChannelType,
  companionIds,
  getSystemMessageConfig,
  listChannels,
  type ServerSystemMessageConfig,
  updateSystemMessageConfig,
  useAuthStore,
  useChannelStore,
} from '@meza/core';
import { useEffect, useMemo, useState } from 'react';
import {
  Callout,
  SettingsGroup,
  SettingsPage,
  SwitchRow,
  useUnsavedChanges,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

interface SystemMessagesSectionProps {
  serverId: string;
}

const TEMPLATE_MAX_LEN = 512;

interface EventConfig {
  key: string;
  label: string;
  enabledField: keyof Pick<
    ServerSystemMessageConfig,
    | 'joinEnabled'
    | 'leaveEnabled'
    | 'kickEnabled'
    | 'banEnabled'
    | 'timeoutEnabled'
  >;
  templateField: keyof Pick<
    ServerSystemMessageConfig,
    | 'joinTemplate'
    | 'leaveTemplate'
    | 'kickTemplate'
    | 'banTemplate'
    | 'timeoutTemplate'
  >;
  variables: string[];
  placeholder: string;
}

const WELCOME_EVENTS: EventConfig[] = [
  {
    key: 'join',
    label: 'Member Join',
    enabledField: 'joinEnabled',
    templateField: 'joinTemplate',
    variables: ['{user}'],
    placeholder: '{user} joined the server',
  },
  {
    key: 'leave',
    label: 'Member Leave',
    enabledField: 'leaveEnabled',
    templateField: 'leaveTemplate',
    variables: ['{user}'],
    placeholder: '{user} left the server',
  },
];

const MOD_LOG_EVENTS: EventConfig[] = [
  {
    key: 'kick',
    label: 'Member Kick',
    enabledField: 'kickEnabled',
    templateField: 'kickTemplate',
    variables: ['{user}', '{actor}', '{reason}'],
    placeholder: '{user} was kicked by {actor}',
  },
  {
    key: 'ban',
    label: 'Member Ban',
    enabledField: 'banEnabled',
    templateField: 'banTemplate',
    variables: ['{user}', '{actor}', '{reason}'],
    placeholder: '{user} was banned by {actor}',
  },
  {
    key: 'timeout',
    label: 'Member Timeout',
    enabledField: 'timeoutEnabled',
    templateField: 'timeoutTemplate',
    variables: ['{user}', '{actor}', '{reason}', '{duration}'],
    placeholder: '{user} was timed out by {actor} for {duration}',
  },
];

const EMPTY_CHANNELS: never[] = [];

/** The fields the save sends, normalized so drafts compare cleanly. */
function normalize(c: Partial<ServerSystemMessageConfig>) {
  return {
    welcomeChannelId: c.welcomeChannelId ?? '',
    modLogChannelId: c.modLogChannelId ?? '',
    joinEnabled: c.joinEnabled !== false,
    joinTemplate: c.joinTemplate ?? '',
    leaveEnabled: c.leaveEnabled !== false,
    leaveTemplate: c.leaveTemplate ?? '',
    kickEnabled: c.kickEnabled !== false,
    kickTemplate: c.kickTemplate ?? '',
    banEnabled: c.banEnabled !== false,
    banTemplate: c.banTemplate ?? '',
    timeoutEnabled: c.timeoutEnabled !== false,
    timeoutTemplate: c.timeoutTemplate ?? '',
  };
}

function sameConfig(
  a: Partial<ServerSystemMessageConfig>,
  b: Partial<ServerSystemMessageConfig>,
) {
  const na = normalize(a);
  const nb = normalize(b);
  return (Object.keys(na) as (keyof typeof na)[]).every((k) => na[k] === nb[k]);
}

/** The server's reason a template was refused (InvalidArgument), if any. */
function templateError(err: unknown): string | null {
  const e = err as { name?: unknown; code?: unknown; rawMessage?: unknown };
  if (
    e?.name === 'ConnectError' &&
    e.code === 3 &&
    typeof e.rawMessage === 'string' &&
    e.rawMessage
  ) {
    const m = e.rawMessage;
    return `${m.charAt(0).toUpperCase()}${m.slice(1)}${/[.!?]$/.test(m) ? '' : '.'}`;
  }
  return null;
}

/**
 * The channels system messages can go to: every text channel you can see,
 * private ones too, since a staff-only mod log is usually what you want.
 * Voice channels' text chats are left out: the sidebar shows them as part of
 * their voice channel, not as text channels.
 */
export function systemMessageChannels(channels: Channel[]): Channel[] {
  const voiceChats = companionIds(channels);
  return channels.filter(
    (c) => c.type === ChannelType.TEXT && !voiceChats.has(c.id),
  );
}

/**
 * What to call a configured channel the picker doesn't list: a voice
 * channel's text chat by its voice channel; otherwise, once your channels are
 * in, one you can't see.
 */
export function unlistedLabel(
  channelId: string,
  channels: Channel[] | undefined,
): string {
  if (!channels) return 'A channel that didn’t load';
  const voice = channels.find((c) => c.voiceTextChannelId === channelId);
  if (voice) return `#${voice.name} (voice channel chat)`;
  return 'A private channel you can’t see';
}

export function SystemMessagesSection({
  serverId,
}: SystemMessagesSectionProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const loadedChannels = useChannelStore((s) => s.byServer[serverId]);
  const channels = loadedChannels ?? EMPTY_CHANNELS;

  const [saved, setSaved] = useState<Partial<ServerSystemMessageConfig>>({});
  const [config, setConfig] = useState<Partial<ServerSystemMessageConfig>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const textChannels = useMemo(
    () => systemMessageChannels(channels),
    [channels],
  );
  // With no channel picked, the server posts to the first default text
  // channel (the ones Onboarding suggests), or nowhere if there is none.
  const fallbackChannel = useMemo(
    () => channels.find((c) => c.isDefault && c.type === ChannelType.TEXT),
    [channels],
  );

  const hasOverLimitTemplate = [...WELCOME_EVENTS, ...MOD_LOG_EVENTS].some(
    (evt) => (config[evt.templateField] ?? '').length > TEMPLATE_MAX_LEN,
  );

  useEffect(() => {
    if (!isAuthenticated || !serverId) return;
    // Wait for the channels too: until they're in, every configured channel
    // would look like one you can't see.
    const configLoaded = getSystemMessageConfig(serverId)
      .then((cfg) => {
        if (cfg) {
          setSaved(cfg);
          setConfig(cfg);
        }
      })
      .catch((err) =>
        setLoadError(
          settingsErrorMessage(err, 'Couldn’t load system messages.'),
        ),
      );
    Promise.allSettled([listChannels(serverId), configLoaded]).then(() =>
      setLoading(false),
    );
  }, [serverId, isAuthenticated]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const n = normalize(config);
      const result = await updateSystemMessageConfig(serverId, n);
      const next = result ?? config;
      setSaved(next);
      setConfig(next);
    } catch (err) {
      setError(
        templateError(err) ??
          settingsErrorMessage(
            err,
            'Couldn’t save system messages. Try again.',
          ),
      );
    } finally {
      setSaving(false);
    }
  };

  useUnsavedChanges({
    dirty: !loading && !sameConfig(config, saved),
    saving,
    canSave: !hasOverLimitTemplate,
    error,
    onSave: handleSave,
    onReset: () => {
      setConfig(saved);
      setError(null);
    },
  });

  if (loading) {
    return <p className="text-sm text-text-muted">Loading…</p>;
  }

  const defaultLabel = fallbackChannel
    ? `Not set: uses #${fallbackChannel.name}, your first default channel`
    : 'Not set: nothing is posted (no default channel)';

  return (
    <SettingsPage
      title="System Messages"
      description="Automatic messages Meza posts when people join or leave, and when moderators act."
    >
      {loadError && <Callout tone="danger">{loadError}</Callout>}

      <ChannelCard
        title="Welcome Channel"
        description="Where join and leave messages appear."
        defaultLabel={defaultLabel}
        channelId={config.welcomeChannelId}
        onChannelChange={(id) =>
          setConfig((prev) => ({ ...prev, welcomeChannelId: id || undefined }))
        }
        textChannels={textChannels}
        labelUnlisted={(id) => unlistedLabel(id, loadedChannels)}
        events={WELCOME_EVENTS}
        config={config}
        onConfigChange={setConfig}
      />

      <ChannelCard
        title="Mod Log Channel"
        description="Where kicks, bans and timeouts are logged. New reports are announced here only when you pick a channel. Members who can read the channel can read the log, so a staff-only channel is usually best."
        defaultLabel={defaultLabel}
        channelId={config.modLogChannelId}
        onChannelChange={(id) =>
          setConfig((prev) => ({ ...prev, modLogChannelId: id || undefined }))
        }
        textChannels={textChannels}
        labelUnlisted={(id) => unlistedLabel(id, loadedChannels)}
        events={MOD_LOG_EVENTS}
        config={config}
        onConfigChange={setConfig}
      />
    </SettingsPage>
  );
}

export function ChannelCard({
  title,
  description,
  defaultLabel,
  channelId,
  onChannelChange,
  textChannels,
  labelUnlisted,
  events,
  config,
  onConfigChange,
}: {
  title: string;
  description: string;
  defaultLabel: string;
  channelId: string | undefined;
  onChannelChange: (id: string) => void;
  textChannels: Channel[];
  /** Names a configured channel that textChannels leaves out. */
  labelUnlisted: (channelId: string) => string;
  events: EventConfig[];
  config: Partial<ServerSystemMessageConfig>;
  onConfigChange: (
    fn: (
      prev: Partial<ServerSystemMessageConfig>,
    ) => Partial<ServerSystemMessageConfig>,
  ) => void;
}) {
  return (
    <SettingsGroup title={title} description={description}>
      <div className="space-y-4 rounded-lg border border-border p-4">
        {/* Channel dropdown */}
        <div>
          <label
            htmlFor={`sysmsg-channel-${title}`}
            className="mb-1 block text-xs font-medium text-text-muted"
          >
            Channel
          </label>
          <select
            id={`sysmsg-channel-${title}`}
            value={channelId ?? ''}
            onChange={(e) => onChannelChange(e.target.value)}
            className="w-full rounded-md border border-border bg-bg-surface px-3 py-1.5 text-sm text-text focus:border-accent focus:outline-none"
          >
            <option value="">{defaultLabel}</option>
            {/* A configured channel the list leaves out still shows as set, so
                "Not set" can clear it. */}
            {channelId && !textChannels.some((ch) => ch.id === channelId) && (
              <option value={channelId}>{labelUnlisted(channelId)}</option>
            )}
            {textChannels.map((ch) => (
              <option key={ch.id} value={ch.id}>
                #{ch.name}
                {ch.isPrivate ? ' (private)' : ''}
              </option>
            ))}
          </select>
        </div>

        {/* Event toggles + templates */}
        {events.map((evt) => (
          <EventRow
            key={evt.key}
            event={evt}
            enabled={config[evt.enabledField] !== false}
            template={config[evt.templateField] ?? ''}
            onEnabledChange={(v) =>
              onConfigChange((prev) => ({ ...prev, [evt.enabledField]: v }))
            }
            onTemplateChange={(v) =>
              onConfigChange((prev) => ({
                ...prev,
                [evt.templateField]: v || undefined,
              }))
            }
          />
        ))}
      </div>
    </SettingsGroup>
  );
}

function EventRow({
  event,
  enabled,
  template,
  onEnabledChange,
  onTemplateChange,
}: {
  event: EventConfig;
  enabled: boolean;
  template: string;
  onEnabledChange: (v: boolean) => void;
  onTemplateChange: (v: string) => void;
}) {
  const overLimit = template.length > TEMPLATE_MAX_LEN;

  return (
    <div className="space-y-1.5">
      <SwitchRow
        label={event.label}
        checked={enabled}
        onChange={onEnabledChange}
      />

      {/* Template input */}
      {enabled && (
        <div>
          <input
            type="text"
            aria-label={`${event.label} message`}
            value={template}
            onChange={(e) => onTemplateChange(e.target.value)}
            placeholder={event.placeholder}
            className="w-full rounded-md border border-border bg-bg-surface px-3 py-1.5 text-sm text-text placeholder:text-text-muted focus:border-accent focus:outline-none"
          />
          <div className="mt-0.5 flex items-center justify-between text-xs text-text-subtle">
            <span>Variables: {event.variables.join(', ')}</span>
            {template && (
              <span className={overLimit ? 'text-error' : ''}>
                {template.length}/{TEMPLATE_MAX_LEN}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
