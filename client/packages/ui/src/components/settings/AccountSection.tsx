import { useAuthStore } from '@meza/core';
import { openProfilePane } from '../../stores/tiling.ts';
import { Avatar } from '../shared/Avatar.tsx';
import {
  buttonStyles,
  SettingsGroup,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { useSettingsNavigate } from './SettingsShell.tsx';

export function AccountSection() {
  const user = useAuthStore((s) => s.user);
  const navigate = useSettingsNavigate();

  if (!user) return null;
  const name = user.displayName || user.username;

  return (
    <SettingsPage title="My Account">
      <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border bg-bg-surface p-4">
        <Avatar avatarUrl={user.avatarUrl} displayName={name} size="xl" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-lg font-semibold text-text">{name}</div>
          <div className="truncate text-sm text-text-muted">
            @{user.username}
          </div>
        </div>
        <button
          type="button"
          className={buttonStyles.primary}
          onClick={() => openProfilePane(user.id, true)}
        >
          Edit profile
        </button>
      </div>
      <p className="-mt-5 text-xs text-text-subtle">
        Your display name, picture and bio are part of your profile, which opens
        in its own panel.
      </p>

      <SettingsGroup title="Signing in">
        <dl className="divide-y divide-border/60 rounded-lg border border-border">
          <AccountRow label="Username" value={`@${user.username}`} />
          <AccountRow
            label="Email"
            value="Used to sign in and to recover your account. For privacy, it isn’t shown in the app."
          />
          <AccountRow
            label="Password"
            value="Changing it also gives you a new recovery phrase."
            action={
              <button
                type="button"
                className={`${buttonStyles.secondary} ${buttonStyles.small}`}
                onClick={() => navigate('security')}
              >
                Change password
              </button>
            }
          />
        </dl>
      </SettingsGroup>
    </SettingsPage>
  );
}

function AccountRow({
  label,
  value,
  action,
}: {
  label: string;
  value: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0">
        <dt className="text-sm font-medium text-text">{label}</dt>
        <dd className="text-sm text-text-muted">{value}</dd>
      </div>
      {action}
    </div>
  );
}
