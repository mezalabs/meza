import {
  listBlocks,
  unblockUser,
  updateProfile,
  useAuthStore,
  useBlockStore,
} from '@meza/core';
import { useEffect, useState } from 'react';
import { Avatar } from '../shared/Avatar.tsx';
import {
  buttonStyles,
  RadioCard,
  SettingsGroup,
  SettingsPage,
  useInstantSave,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

const DEFAULTS = {
  dmPrivacy: 'message_requests',
  friendRequestPrivacy: 'everyone',
  profilePrivacy: 'everyone',
} as const;

const DM_PRIVACY_OPTIONS = [
  {
    value: 'anyone',
    label: 'Anyone',
    description: 'Anyone can send you a direct message.',
  },
  {
    value: 'message_requests',
    label: 'Message Requests',
    description:
      'People who share a server with you can DM freely. Others go through message requests.',
  },
  {
    value: 'friends',
    label: 'Friends Only',
    description:
      'Only friends can DM you freely. Others go through message requests.',
  },
  {
    value: 'mutual_servers',
    label: 'Mutual Servers Only',
    description: 'Only people who share a server with you can DM you.',
  },
  {
    value: 'nobody',
    label: 'Nobody',
    description: 'No one can send you new direct messages.',
  },
] as const;

const FRIEND_REQUEST_PRIVACY_OPTIONS = [
  {
    value: 'everyone',
    label: 'Everyone',
    description: 'Anyone can send you a friend request.',
  },
  {
    value: 'server_co_members',
    label: 'Server Members',
    description:
      'Only people who share a server with you can send friend requests.',
  },
  {
    value: 'nobody',
    label: 'Nobody',
    description: 'No one can send you friend requests.',
  },
] as const;

export const PROFILE_PRIVACY_OPTIONS = [
  {
    value: 'everyone',
    label: 'Everyone',
    description: 'Anyone can see your full profile.',
  },
  {
    value: 'server_co_members',
    label: 'Server Members',
    description:
      'Friends and people who share a server with you can see your full profile.',
  },
  {
    value: 'friends',
    label: 'Friends Only',
    description: 'Only friends can see your full profile.',
  },
  {
    value: 'nobody',
    label: 'Nobody',
    description:
      'No one can see your full profile. Others see only your username and avatar.',
  },
] as const;

function PrivacyRadioGroup({
  label,
  description,
  name,
  options,
  currentValue,
  defaultValue,
  saving,
  onChange,
}: {
  label: string;
  description: string;
  name: string;
  options: ReadonlyArray<{ value: string; label: string; description: string }>;
  currentValue: string;
  defaultValue: string;
  saving: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <SettingsGroup title={label} description={description}>
      <div role="radiogroup" aria-label={label} className="space-y-2">
        {options.map((option) => (
          <RadioCard
            key={option.value}
            name={name}
            value={option.value}
            checked={currentValue === option.value}
            onChange={onChange}
            label={option.label}
            description={option.description}
            badge={option.value === defaultValue ? 'Default' : undefined}
            disabled={saving}
          />
        ))}
      </div>
    </SettingsGroup>
  );
}

export function PrivacySection() {
  const user = useAuthStore((s) => s.user);
  const blockedUsers = useBlockStore((s) => s.blockedUsers);
  const instantSave = useInstantSave();
  const [saving, setSaving] = useState(false);
  const [unblockError, setUnblockError] = useState<string | null>(null);
  const [unblocking, setUnblocking] = useState<string | null>(null);

  useEffect(() => {
    listBlocks().catch(() => {});
  }, []);

  if (!user) return null;

  const currentPrivacy = user.dmPrivacy || DEFAULTS.dmPrivacy;
  const currentFriendRequestPrivacy =
    user.friendRequestPrivacy || DEFAULTS.friendRequestPrivacy;
  const currentProfilePrivacy = user.profilePrivacy || DEFAULTS.profilePrivacy;

  async function handlePrivacyUpdate(field: string, value: string) {
    if (saving) return;
    setSaving(true);
    await instantSave(
      () => updateProfile({ [field]: value }),
      (err) =>
        settingsErrorMessage(err, "Couldn't save this setting. Try again."),
    );
    setSaving(false);
  }

  async function handleUnblock(userId: string) {
    setUnblocking(userId);
    setUnblockError(null);
    try {
      await unblockUser(userId);
    } catch (err) {
      setUnblockError(
        settingsErrorMessage(err, "Couldn't unblock this person. Try again."),
      );
    } finally {
      setUnblocking(null);
    }
  }

  return (
    <SettingsPage
      title="Privacy & Safety"
      description="Choose who can reach you and what they can see. Changes save as soon as you pick an option."
    >
      <PrivacyRadioGroup
        label="Direct messages"
        description="Who can start a direct message with you. Message requests wait in your inbox until you accept them."
        name="dm-privacy"
        options={DM_PRIVACY_OPTIONS}
        currentValue={currentPrivacy}
        defaultValue={DEFAULTS.dmPrivacy}
        saving={saving}
        onChange={(value) => handlePrivacyUpdate('dmPrivacy', value)}
      />

      <PrivacyRadioGroup
        label="Friend requests"
        description="Who can send you a friend request."
        name="friend-request-privacy"
        options={FRIEND_REQUEST_PRIVACY_OPTIONS}
        currentValue={currentFriendRequestPrivacy}
        defaultValue={DEFAULTS.friendRequestPrivacy}
        saving={saving}
        onChange={(value) => handlePrivacyUpdate('friendRequestPrivacy', value)}
      />

      <PrivacyRadioGroup
        label="Profile"
        description="Who can see your full profile, such as your bio and banner. Anyone can always see your name, username and avatar."
        name="profile-privacy"
        options={PROFILE_PRIVACY_OPTIONS}
        currentValue={currentProfilePrivacy}
        defaultValue={DEFAULTS.profilePrivacy}
        saving={saving}
        onChange={(value) => handlePrivacyUpdate('profilePrivacy', value)}
      />

      <SettingsGroup
        title="Blocked users"
        description="People you block can't send you direct messages, and blocking someone removes them from your friends."
      >
        {unblockError && (
          <p role="alert" className="text-xs text-error">
            {unblockError}
          </p>
        )}
        {blockedUsers.length === 0 ? (
          <p className="text-xs text-text-subtle">
            You haven't blocked anyone. To block someone, right-click their name
            and choose Block.
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {blockedUsers.map((blocked) => {
              const name = blocked.displayName || blocked.username;
              return (
                <li
                  key={blocked.id}
                  className="flex items-center justify-between gap-3 px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Avatar
                      avatarUrl={blocked.avatarUrl}
                      displayName={name}
                      size="md"
                    />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-text">
                        {name}
                      </div>
                      <div className="truncate text-xs text-text-subtle">
                        @{blocked.username}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`${buttonStyles.ghost} ${buttonStyles.small}`}
                    disabled={unblocking === blocked.id}
                    aria-label={`Unblock ${name}`}
                    onClick={() => handleUnblock(blocked.id)}
                  >
                    {unblocking === blocked.id ? 'Unblocking…' : 'Unblock'}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}
