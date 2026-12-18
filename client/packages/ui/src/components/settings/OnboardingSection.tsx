import {
  type Channel,
  ChannelType,
  getServer,
  listChannels,
  listRoles,
  type Role,
  updateChannel,
  updateRole,
  updateServer,
  useAuthStore,
  useChannelStore,
  useRoleStore,
  useServerStore,
} from '@meza/core';
import { HashIcon, SpeakerHighIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useState } from 'react';
import { roleColorHex } from '../../utils/color.ts';
import {
  Callout,
  CharCounter,
  SettingsGroup,
  SettingsPage,
  SwitchRow,
  useUnsavedChanges,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import {
  hasElevatedPermissions,
  selfAssignBlockReason,
} from './settingsRoles.ts';
import { useServerAccess } from './useServerAccess.ts';

interface OnboardingSectionProps {
  serverId: string;
}

const EMPTY_CHANNELS: never[] = [];
const EMPTY_ROLES: never[] = [];
const WELCOME_MAX = 5000;
const RULES_MAX = 25;

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export function OnboardingSection({ serverId }: OnboardingSectionProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const server = useServerStore((s) => s.servers[serverId]);
  const channels = useChannelStore(
    (s) => s.byServer[serverId] ?? EMPTY_CHANNELS,
  );
  const allRoles = useRoleStore((s) => s.byServer[serverId] ?? EMPTY_ROLES);
  const access = useServerAccess(serverId);

  // @everyone (id = server id) can never be self-assignable.
  const roles = useMemo(
    () => allRoles.filter((r) => r.id !== serverId),
    [allRoles, serverId],
  );
  // Only public text channels can be suggested to new members.
  const eligibleChannels = useMemo(
    () => channels.filter((c) => !c.isPrivate && c.type === ChannelType.TEXT),
    [channels],
  );

  const savedChannelIds = useMemo(
    () => new Set(eligibleChannels.filter((c) => c.isDefault).map((c) => c.id)),
    [eligibleChannels],
  );
  const savedRoleIds = useMemo(
    () => new Set(roles.filter((r) => r.isSelfAssignable).map((r) => r.id)),
    [roles],
  );

  const [onboardingEnabled, setOnboardingEnabled] = useState(false);
  const [welcomeMessage, setWelcomeMessage] = useState('');
  const [rules, setRules] = useState('');
  const [rulesRequired, setRulesRequired] = useState(false);
  const [defaultChannelIds, setDefaultChannelIds] = useState<Set<string>>(
    new Set(),
  );
  const [selfAssignableRoleIds, setSelfAssignableRoleIds] = useState<
    Set<string>
  >(new Set());

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAuthenticated || !serverId) return;
    getServer(serverId);
    listChannels(serverId).catch(() => {});
    listRoles(serverId).catch(() => {});
  }, [serverId, isAuthenticated]);

  useEffect(() => {
    if (!server) return;
    setOnboardingEnabled(server.onboardingEnabled);
    setWelcomeMessage(server.welcomeMessage);
    setRules(server.rules);
    setRulesRequired(server.rulesRequired);
  }, [server]);

  useEffect(() => setDefaultChannelIds(savedChannelIds), [savedChannelIds]);
  useEffect(() => setSelfAssignableRoleIds(savedRoleIds), [savedRoleIds]);

  const rulesLineCount = rules.split('\n').filter((l) => l.trim()).length;
  const welcomeOverLimit = welcomeMessage.length > WELCOME_MAX;
  const rulesOverLimit = rulesLineCount > RULES_MAX;
  const effectiveRulesRequired = onboardingEnabled ? rulesRequired : false;

  const dirty =
    !!server &&
    (onboardingEnabled !== server.onboardingEnabled ||
      welcomeMessage !== server.welcomeMessage ||
      rules !== server.rules ||
      effectiveRulesRequired !== server.rulesRequired ||
      !sameIds(defaultChannelIds, savedChannelIds) ||
      !sameIds(selfAssignableRoleIds, savedRoleIds));

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await updateServer(serverId, {
        welcomeMessage,
        rules,
        onboardingEnabled,
        rulesRequired: effectiveRulesRequired,
      });

      const updates: Promise<unknown>[] = [];
      for (const ch of eligibleChannels) {
        const shouldBeDefault = defaultChannelIds.has(ch.id);
        if (ch.isDefault !== shouldBeDefault) {
          updates.push(updateChannel(ch.id, { isDefault: shouldBeDefault }));
        }
      }
      for (const r of roles) {
        const shouldBeSelfAssignable = selfAssignableRoleIds.has(r.id);
        if (r.isSelfAssignable !== shouldBeSelfAssignable) {
          updates.push(
            updateRole(r.id, { isSelfAssignable: shouldBeSelfAssignable }),
          );
        }
      }
      await Promise.all(updates);
      await Promise.all([listChannels(serverId), listRoles(serverId)]);
    } catch (err) {
      setError(
        settingsErrorMessage(err, 'Couldn’t save onboarding. Try again.'),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    if (!server) return;
    setOnboardingEnabled(server.onboardingEnabled);
    setWelcomeMessage(server.welcomeMessage);
    setRules(server.rules);
    setRulesRequired(server.rulesRequired);
    setDefaultChannelIds(savedChannelIds);
    setSelfAssignableRoleIds(savedRoleIds);
    setError(null);
  };

  useUnsavedChanges({
    dirty,
    saving,
    canSave: !welcomeOverLimit && !rulesOverLimit,
    error,
    onSave: handleSave,
    onReset: handleReset,
  });

  if (!server) {
    return <p className="text-sm text-text-muted">Loading…</p>;
  }

  const dependent = onboardingEnabled ? '' : 'opacity-60';

  return (
    <SettingsPage
      title="Onboarding"
      description="What new members see when they join: a welcome, your rules, and channels and roles to pick."
    >
      <SwitchRow
        label="Enable Onboarding"
        description="Show a welcome wizard to new members when they join."
        checked={onboardingEnabled}
        onChange={setOnboardingEnabled}
      />

      {!onboardingEnabled && (
        <Callout tone="info">
          Onboarding is off. You can prepare everything below; it takes effect
          once you turn onboarding on.
        </Callout>
      )}

      <div className={`space-y-8 transition-opacity ${dependent}`}>
        <SettingsGroup title="Welcome message">
          <div className="space-y-1">
            <label htmlFor="welcome-message" className="sr-only">
              Welcome Message
            </label>
            <textarea
              id="welcome-message"
              value={welcomeMessage}
              onChange={(e) => setWelcomeMessage(e.target.value)}
              rows={4}
              placeholder="Welcome to our server! We're glad to have you."
              aria-invalid={welcomeOverLimit}
              className="w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text placeholder:text-text-muted focus:border-accent focus:outline-none"
            />
            <CharCounter length={welcomeMessage.length} max={WELCOME_MAX} />
          </div>
        </SettingsGroup>

        <SettingsGroup
          title="Rules"
          description={`One rule per line, up to ${RULES_MAX}.`}
        >
          <div className="space-y-1">
            <label htmlFor="rules" className="sr-only">
              Rules
            </label>
            <textarea
              id="rules"
              value={rules}
              onChange={(e) => setRules(e.target.value)}
              rows={6}
              placeholder="Be kind to each other"
              aria-invalid={rulesOverLimit}
              className="w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text placeholder:text-text-muted focus:border-accent focus:outline-none"
            />
            <p
              className={`text-xs tabular-nums ${rulesOverLimit ? 'text-error' : 'text-text-subtle'}`}
            >
              {rulesLineCount}/{RULES_MAX} rules
            </p>
          </div>
          <SwitchRow
            label="Require Rules Acknowledgement"
            description={
              onboardingEnabled
                ? 'New members can’t send messages until they accept the rules.'
                : 'Available once onboarding is on.'
            }
            checked={effectiveRulesRequired}
            onChange={setRulesRequired}
            disabled={!onboardingEnabled}
          />
        </SettingsGroup>

        <SettingsGroup
          title="Default Channels"
          description="Suggested to new members in the wizard. Only public text channels can be suggested."
        >
          <div className="space-y-1">
            {eligibleChannels.map((ch) => (
              <ChannelToggle
                key={ch.id}
                channel={ch}
                checked={defaultChannelIds.has(ch.id)}
                onChange={(checked) => {
                  const next = new Set(defaultChannelIds);
                  if (checked) next.add(ch.id);
                  else next.delete(ch.id);
                  setDefaultChannelIds(next);
                }}
              />
            ))}
            {eligibleChannels.length === 0 && (
              <p className="text-xs text-text-subtle">
                No public text channels yet.
              </p>
            )}
          </div>
        </SettingsGroup>

        <SettingsGroup
          title="Self-Assignable Roles"
          description="Roles members can give themselves during onboarding. Anyone who joins can pick them, so only offer roles you’d hand to anyone."
        >
          <div className="space-y-1">
            {roles.map((r) => {
              const checked = selfAssignableRoleIds.has(r.id);
              const blocked = selfAssignBlockReason(
                r.permissions,
                access.permissions,
                access.isOwner,
              );
              return (
                <RoleToggle
                  key={r.id}
                  role={r}
                  checked={checked}
                  // Always allow turning a blocked role off.
                  disabled={!checked && (blocked !== null || !access.loaded)}
                  note={
                    blocked === 'admin'
                      ? 'Has Administrator, so it can’t be self-assignable.'
                      : blocked === 'exceeds'
                        ? 'Has permissions you don’t have.'
                        : checked && hasElevatedPermissions(r.permissions)
                          ? 'Warning: lets anyone who picks it moderate or manage the server.'
                          : undefined
                  }
                  warn={
                    blocked === null &&
                    checked &&
                    hasElevatedPermissions(r.permissions)
                  }
                  onChange={(next) => {
                    const ids = new Set(selfAssignableRoleIds);
                    if (next) ids.add(r.id);
                    else ids.delete(r.id);
                    setSelfAssignableRoleIds(ids);
                  }}
                />
              );
            })}
            {roles.length === 0 && (
              <p className="text-xs text-text-subtle">
                No roles yet. Create one under Roles.
              </p>
            )}
          </div>
        </SettingsGroup>
      </div>
    </SettingsPage>
  );
}

function ChannelToggle({
  channel,
  checked,
  onChange,
}: {
  channel: Channel;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const Icon = channel.type === ChannelType.VOICE ? SpeakerHighIcon : HashIcon;
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-bg-surface">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 rounded border-border bg-bg-surface accent-accent"
      />
      <Icon size={14} className="text-text-subtle" aria-hidden="true" />
      <span className="text-sm text-text">{channel.name}</span>
    </label>
  );
}

function RoleToggle({
  role,
  checked,
  disabled,
  note,
  warn,
  onChange,
}: {
  role: Role;
  checked: boolean;
  disabled: boolean;
  note?: string;
  warn: boolean;
  onChange: (checked: boolean) => void;
}) {
  const colorHex = roleColorHex(role.color);
  return (
    <label
      className={`flex items-start gap-2 rounded-md px-2 py-1.5 ${
        disabled
          ? 'cursor-not-allowed opacity-60'
          : 'cursor-pointer hover:bg-bg-surface'
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 rounded border-border bg-bg-surface accent-accent"
      />
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          {colorHex && (
            <span
              className="h-3 w-3 rounded-full"
              style={{ backgroundColor: colorHex }}
              aria-hidden="true"
            />
          )}
          <span className="text-sm text-text">{role.name}</span>
        </span>
        {note && (
          <span
            className={`block text-xs ${warn ? 'text-warning' : 'text-text-muted'}`}
          >
            {note}
          </span>
        )}
      </span>
    </label>
  );
}
