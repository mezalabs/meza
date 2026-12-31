import { useFederationStore, useServerStore } from '@meza/core';
import { AuditLogSection } from './AuditLogSection.tsx';
import { BansSection } from './BansSection.tsx';
import { DefaultPrivacySection } from './DefaultPrivacySection.tsx';
import { DeleteServerSection } from './DeleteServerSection.tsx';
import { EmojisSection } from './EmojisSection.tsx';
import { InvitesSection } from './InvitesSection.tsx';
import { LeaveServerSection } from './LeaveServerSection.tsx';
import { MembersSection } from './MembersSection.tsx';
import { OnboardingSection } from './OnboardingSection.tsx';
import { OverviewSection } from './OverviewSection.tsx';
import { ReportsSection } from './ReportsSection.tsx';
import { RolesSection } from './RolesSection.tsx';
import { AccessFailedNotice, SettingsNotice } from './SettingsPrimitives.tsx';
import { SettingsShell } from './SettingsShell.tsx';
import { SoundsSection } from './SoundsSection.tsx';
import { SystemMessagesSection } from './SystemMessagesSection.tsx';
import {
  SERVER_SECTIONS,
  type ServerSectionId,
  visibleSections,
} from './settingsSections.ts';
import { TransferOwnershipSection } from './TransferOwnershipSection.tsx';
import { useServerAccess } from './useServerAccess.ts';

interface ServerSettingsViewProps {
  serverId: string;
  /** The section to open on, such as "roles". */
  section?: string;
}

export function ServerSettingsView({
  serverId,
  section,
}: ServerSettingsViewProps) {
  const exists = useServerStore((s) => !!s.servers[serverId]);
  const access = useServerAccess(serverId);
  // Leaving a federated server goes through its own instance, which this
  // page doesn't do yet, so it isn't offered there.
  const federated = useFederationStore((s) => serverId in s.serverIndex);

  if (!exists) {
    return (
      <SettingsNotice>
        This server isn’t available anymore. You may have left it or been
        removed.
      </SettingsNotice>
    );
  }
  if (access.failed) return <AccessFailedNotice onRetry={access.retry} />;
  if (!access.loaded) {
    return <SettingsNotice>Loading…</SettingsNotice>;
  }

  const sections = visibleSections(SERVER_SECTIONS, access).filter(
    (s) => !(federated && s.id === 'leave'),
  );

  return (
    <SettingsShell
      key={serverId}
      title="Server Settings"
      navLabel="Server settings sections"
      sections={sections}
      initialSection={section}
      renderSection={(s) =>
        renderServerSettingsContent(s.id, serverId, access.isOwner)
      }
      empty={
        <SettingsNotice>
          You don’t have permission to change this server’s settings.
        </SettingsNotice>
      }
    />
  );
}

function renderServerSettingsContent(
  section: ServerSectionId,
  serverId: string,
  isOwner: boolean,
) {
  switch (section) {
    case 'overview':
      return <OverviewSection serverId={serverId} />;
    case 'onboarding':
      return <OnboardingSection serverId={serverId} />;
    case 'system-messages':
      return <SystemMessagesSection serverId={serverId} />;
    case 'privacy':
      return <DefaultPrivacySection serverId={serverId} />;
    case 'members':
      return <MembersSection serverId={serverId} />;
    case 'roles':
      return <RolesSection serverId={serverId} />;
    case 'invites':
      return <InvitesSection serverId={serverId} />;
    case 'reports':
      return <ReportsSection serverId={serverId} />;
    case 'bans':
      return <BansSection serverId={serverId} />;
    case 'audit-log':
      return <AuditLogSection serverId={serverId} />;
    case 'emojis':
      return <EmojisSection serverId={serverId} />;
    case 'soundboard':
      return <SoundsSection serverId={serverId} />;
    case 'leave':
      return <LeaveServerSection serverId={serverId} isOwner={isOwner} />;
    case 'transfer':
      return <TransferOwnershipSection serverId={serverId} />;
    case 'delete':
      return <DeleteServerSection serverId={serverId} />;
  }
}
