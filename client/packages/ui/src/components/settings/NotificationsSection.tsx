import {
  type BadgeMode,
  type SoundType,
  soundManager,
  useNotificationSettingsStore,
} from '@meza/core';
import { LevelOptions } from '../notifications/NotificationControls.tsx';
import { savePref, useInheritedLevel } from '../notifications/state.ts';
import {
  buttonStyles,
  RadioCard,
  SettingsGroup,
  SettingsPage,
  SwitchRow,
} from './SettingsPrimitives.tsx';

const SOUND_GROUPS: {
  title: string;
  sounds: { type: SoundType; label: string }[];
}[] = [
  {
    title: 'Messages',
    sounds: [
      { type: 'message', label: 'Channel messages' },
      { type: 'dm', label: 'Direct messages' },
      { type: 'mention', label: 'Mentions (@you, @everyone)' },
    ],
  },
  {
    title: 'Voice and calls',
    sounds: [
      { type: 'voice-join', label: 'Someone joins your voice channel' },
      { type: 'voice-leave', label: 'Someone leaves your voice channel' },
      { type: 'call-connect', label: 'Call connected' },
      { type: 'call-end', label: 'Call ended' },
      { type: 'mute', label: 'You mute your microphone' },
      { type: 'unmute', label: 'You unmute your microphone' },
    ],
  },
  {
    title: 'Screen share',
    sounds: [
      { type: 'stream-start', label: 'Someone starts sharing their screen' },
      { type: 'stream-end', label: 'A screen share ends' },
      { type: 'stream-join', label: 'A viewer joins your screen share' },
      { type: 'stream-leave', label: 'A viewer leaves your screen share' },
    ],
  },
];

const BADGE_OPTIONS: {
  value: BadgeMode;
  label: string;
  description: string;
}[] = [
  {
    value: 'all',
    label: 'All unread messages',
    description: 'Count every unread message.',
  },
  {
    value: 'mentions_dms',
    label: 'Mentions and direct messages',
    description: 'Count only mentions of you and direct messages.',
  },
  { value: 'off', label: 'Off', description: 'Show no count on the app icon.' },
];

const DEFAULT_BADGE_MODE: BadgeMode = 'all';

export function NotificationsSection() {
  const soundEnabled = useNotificationSettingsStore((s) => s.soundEnabled);
  const enabledSounds = useNotificationSettingsStore((s) => s.enabledSounds);
  const notificationVolume = useNotificationSettingsStore(
    (s) => s.notificationVolume,
  );
  const badgeMode = useNotificationSettingsStore((s) => s.badgeMode);
  const store = useNotificationSettingsStore.getState;

  return (
    <SettingsPage
      title="Notifications"
      description="Choose which messages notify you, and how this device shows them."
    >
      <SettingsGroup
        title="Default notifications"
        description="Servers, categories and channels you haven’t set yourself follow this. Change one from its bell or right-click menu."
      >
        <DefaultLevel />
        <p className="text-xs text-text-muted">
          Direct and group messages always count as mentions, so they notify
          unless this is Nothing. Mute a conversation from its right-click menu,
          or press and hold it on a phone.
        </p>
      </SettingsGroup>

      <SettingsGroup
        title="App icon badge"
        description="The unread count on the app icon in your dock or taskbar. Only on this device."
      >
        <div
          role="radiogroup"
          aria-label="App icon badge"
          className="space-y-2"
        >
          {BADGE_OPTIONS.map(({ value, label, description }) => (
            <RadioCard
              key={value}
              name="badge-mode"
              value={value}
              checked={badgeMode === value}
              onChange={() => store().setBadgeMode(value)}
              label={label}
              description={description}
              badge={value === DEFAULT_BADGE_MODE ? 'Default' : undefined}
            />
          ))}
        </div>
      </SettingsGroup>

      <SettingsGroup title="Sounds" description="Only on this device.">
        <SwitchRow
          id="notification-master"
          label="Play notification sounds"
          description="Turn off to silence every sound below."
          checked={soundEnabled}
          onChange={(next) => store().setSoundEnabled(next)}
        />
        <fieldset
          disabled={!soundEnabled}
          className={`space-y-6 transition-opacity ${soundEnabled ? '' : 'opacity-50'}`}
        >
          <div className="space-y-2">
            <label
              htmlFor="notification-volume"
              className="flex justify-between text-sm text-text"
            >
              <span>Volume</span>
              <span className="tabular-nums text-text-muted">
                {Math.round(notificationVolume * 100)}%
              </span>
            </label>
            <input
              id="notification-volume"
              type="range"
              min={0}
              max={100}
              step={1}
              value={Math.round(notificationVolume * 100)}
              onChange={(e) =>
                store().setNotificationVolume(Number(e.target.value) / 100)
              }
              className="w-full accent-accent"
            />
          </div>

          {SOUND_GROUPS.map((group) => (
            <div key={group.title} className="space-y-3">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-text-subtle">
                {group.title}
              </h4>
              {group.sounds.map(({ type, label }) => (
                <SwitchRow
                  key={type}
                  id={`notification-${type}`}
                  label={label}
                  checked={enabledSounds[type]}
                  disabled={!soundEnabled}
                  onChange={(next) => store().setEnabledSound(type, next)}
                  trailing={
                    <button
                      type="button"
                      onClick={() => soundManager.preview(type)}
                      className={`${buttonStyles.ghost} ${buttonStyles.small}`}
                      aria-label={`Preview ${label} sound`}
                    >
                      Preview
                    </button>
                  }
                />
              ))}
            </div>
          ))}
        </fieldset>
      </SettingsGroup>
    </SettingsPage>
  );
}

function DefaultLevel() {
  // Nothing above the global scope, so this is its own level or All.
  const level = useInheritedLevel('server', undefined, undefined);
  return (
    <div className="-mx-3">
      <LevelOptions
        value={level}
        onChange={(l) => l && savePref('global', '', { level: l })}
      />
    </div>
  );
}
