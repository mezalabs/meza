import { logout } from '@meza/core';
import { SignOutIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { useAppVersion } from '../../hooks/useAppVersion.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { AccountSection } from './AccountSection.tsx';
import { AdvancedSection } from './AdvancedSection.tsx';
import { AppearanceSection } from './AppearanceSection.tsx';
import { DevicesSection } from './DevicesSection.tsx';
import { EmojisSection } from './EmojisSection.tsx';
import { KeybindsSection } from './KeybindsSection.tsx';
import { NotificationsSection } from './NotificationsSection.tsx';
import { PrivacySection } from './PrivacySection.tsx';
import { SecuritySection } from './SecuritySection.tsx';
import { SettingsShell } from './SettingsShell.tsx';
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
  const [copied, setCopied] = useState(false);

  const handleCopyVersion = () => {
    navigator.clipboard?.writeText(`v${version}`).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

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
        className="px-2 py-1 text-left text-xs text-text-subtle transition-colors hover:text-text-muted"
        onClick={handleCopyVersion}
        aria-label={`Meza version ${version}. Copy to clipboard.`}
        title="Copy version"
      >
        {copied ? 'Copied!' : `Meza v${version}`}
      </button>
    </div>
  );
}

function renderSettingsContent(section: UserSectionId) {
  switch (section) {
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
  }
}
