import { logout } from '@meza/core';
import { SignOutIcon } from '@phosphor-icons/react';
import { useAppVersion } from '../../hooks/useAppVersion.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { AboutSection } from './AboutSection.tsx';
import { AccountSection } from './AccountSection.tsx';
import { AdvancedSection } from './AdvancedSection.tsx';
import { AppearanceSection } from './AppearanceSection.tsx';
import { versionLabel } from './about.ts';
import { DeleteAccountSection } from './DeleteAccountSection.tsx';
import { DevicesSection } from './DevicesSection.tsx';
import { EmojisSection } from './EmojisSection.tsx';
import { KeybindsSection } from './KeybindsSection.tsx';
import { NotificationsSection } from './NotificationsSection.tsx';
import { PrivacySection } from './PrivacySection.tsx';
import { ProfileSettingsSection } from './ProfileSettingsSection.tsx';
import { SecuritySection } from './SecuritySection.tsx';
import { SettingsShell, useSettingsNavigate } from './SettingsShell.tsx';
import { SoundsSection } from './SoundsSection.tsx';
import { StreamingSection } from './StreamingSection.tsx';
import {
  USER_SECTIONS,
  type UserSectionId,
  visibleSections,
} from './settingsSections.ts';
import { VoiceAudioSection } from './VoiceAudioSection.tsx';

interface SettingsViewProps {
  section?: string;
}

export function SettingsView({ section }: SettingsViewProps) {
  const isMobile = useMobile();
  const sections = visibleSections(USER_SECTIONS, {
    permissions: 0n,
    isOwner: false,
    isMobile,
  });

  return (
    <SettingsShell
      title="Settings"
      navLabel="Settings sections"
      sections={sections}
      initialSection={section}
      searchable
      renderSection={(s) => renderSettingsContent(s.id)}
      footer={<SettingsFooter />}
    />
  );
}

function SettingsFooter() {
  const version = useAppVersion();
  const navigate = useSettingsNavigate();

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-text-muted transition-colors hover:bg-bg-surface hover:text-error"
        onClick={() => {
          // clearAuth surfaces a failed durable close in the signed-out UI.
          void logout().catch(() => {});
        }}
        aria-label="Log out"
      >
        <SignOutIcon size={14} aria-hidden="true" />
        Log Out
      </button>
      <button
        type="button"
        className="px-2 py-1 text-left text-xs text-text-subtle transition-colors hover:text-text-muted max-md:py-2.5"
        onClick={() => navigate('about')}
        title="About Meza"
      >
        Meza {versionLabel(version)}
      </button>
    </div>
  );
}

function renderSettingsContent(section: UserSectionId) {
  switch (section) {
    case 'profile':
      return <ProfileSettingsSection />;
    case 'account':
      return <AccountSection />;
    case 'security':
      return <SecuritySection />;
    case 'appearance':
      return <AppearanceSection />;
    case 'keybinds':
      return <KeybindsSection />;
    case 'notifications':
      return <NotificationsSection />;
    case 'privacy':
      return <PrivacySection />;
    case 'devices':
      return <DevicesSection />;
    case 'voice':
      return <VoiceAudioSection />;
    case 'streaming':
      return <StreamingSection />;
    case 'emojis':
      return <EmojisSection />;
    case 'soundboard':
      return <SoundsSection />;
    case 'advanced':
      return <AdvancedSection />;
    case 'delete-account':
      return <DeleteAccountSection />;
    case 'about':
      return <AboutSection />;
  }
}
