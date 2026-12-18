import { ChannelType, deleteChannel, useChannelStore } from '@meza/core';
import { useMemo } from 'react';
import { useMobile } from '../../hooks/useMobile.ts';
import { closeChannelPanes } from '../../stores/tiling.ts';
import { ScopeNotificationPanel } from '../notifications/NotificationControls.tsx';
import { SpaceSettingsSection } from '../spaces/SpaceSettingsSection.tsx';
import { ChannelOverrideEditor } from './ChannelOverrideEditor.tsx';
import { ChannelOverviewSection } from './ChannelOverviewSection.tsx';
import { DeleteByNameSection } from './DeleteByNameSection.tsx';
import { EffectivePermissionsViewer } from './EffectivePermissionsViewer.tsx';
import {
  AccessFailedNotice,
  SettingsNotice,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { SettingsShell } from './SettingsShell.tsx';
import {
  CHANNEL_SECTIONS,
  type ChannelSectionId,
  visibleSections,
} from './settingsSections.ts';
import { useServerAccess } from './useServerAccess.ts';
import { WebhooksSection } from './webhooks/WebhooksSection.tsx';

interface ChannelSettingsViewProps {
  serverId: string;
  channelId: string;
}

export function ChannelSettingsView({
  serverId,
  channelId,
}: ChannelSettingsViewProps) {
  const isMobile = useMobile();
  const channels = useChannelStore((s) => s.byServer[serverId]);
  const channel = useMemo(
    () => channels?.find((c) => c.id === channelId),
    [channels, channelId],
  );
  const access = useServerAccess(serverId);

  if (!channel) {
    return <SettingsNotice>This channel no longer exists.</SettingsNotice>;
  }
  if (access.failed) return <AccessFailedNotice onRetry={access.retry} />;
  if (!access.loaded) return <SettingsNotice>Loading…</SettingsNotice>;

  const sections = visibleSections(CHANNEL_SECTIONS, {
    ...access,
    isMobile,
    isTextChannel: channel.type === ChannelType.TEXT,
  });

  return (
    <div
      className="flex flex-1 min-h-0 min-w-0"
      data-server-id={serverId}
      data-channel-id={channelId}
    >
      <SettingsShell
        key={channelId}
        title="Channel Settings"
        navLabel="Channel settings sections"
        sections={sections}
        renderSection={(s) =>
          renderChannelSettingsContent(s.id, serverId, channelId, channel)
        }
        empty={
          <SettingsNotice>
            You don’t have permission to change this channel’s settings.
          </SettingsNotice>
        }
      />
    </div>
  );
}

function renderChannelSettingsContent(
  section: ChannelSectionId,
  serverId: string,
  channelId: string,
  channel: { name: string; isDefault: boolean; channelGroupId?: string },
) {
  switch (section) {
    case 'overview':
      return (
        <ChannelOverviewSection serverId={serverId} channelId={channelId} />
      );
    case 'notifications':
      return (
        <SettingsPage
          title="Notifications"
          description="Only for you. Overrides the category and server settings."
        >
          <ScopeNotificationPanel
            type="channel"
            id={channelId}
            name={`#${channel.name}`}
            serverId={serverId}
            groupId={channel.channelGroupId || undefined}
          />
        </SettingsPage>
      );
    case 'permissions':
      return (
        <ChannelOverrideEditor serverId={serverId} channelId={channelId} />
      );
    case 'effective':
      return (
        <EffectivePermissionsViewer serverId={serverId} channelId={channelId} />
      );
    case 'webhooks':
      return <WebhooksSection serverId={serverId} channelId={channelId} />;
    case 'space':
      return <SpaceSettingsSection channelId={channelId} />;
    case 'danger':
      return (
        <DeleteByNameSection
          title="Delete Channel"
          description={`Permanently deletes #${channel.name} and all of its messages and files for everyone. This can’t be undone.`}
          name={channel.name}
          inputId="confirm-delete"
          buttonLabel="Delete Channel"
          blockedReason={
            channel.isDefault
              ? 'This is the server’s default channel, where new members land, so it can’t be deleted. Set another channel as the default first.'
              : undefined
          }
          errorFallback="Couldn’t delete the channel."
          onDelete={async () => {
            await deleteChannel(channelId);
            closeChannelPanes(channelId);
          }}
        />
      );
  }
}
