import { deleteChannelGroup, useChannelGroupStore } from '@meza/core';
import { useMemo } from 'react';
import { useMobile } from '../../hooks/useMobile.ts';
import { closeCategoryPanes } from '../../stores/tiling.ts';
import { CategoryOverviewSection } from './CategoryOverviewSection.tsx';
import { ChannelOverrideEditor } from './ChannelOverrideEditor.tsx';
import { DeleteByNameSection } from './DeleteByNameSection.tsx';
import { AccessFailedNotice, SettingsNotice } from './SettingsPrimitives.tsx';
import { SettingsShell } from './SettingsShell.tsx';
import {
  CATEGORY_SECTIONS,
  type CategorySectionId,
  visibleSections,
} from './settingsSections.ts';
import { useServerAccess } from './useServerAccess.ts';

interface CategorySettingsViewProps {
  serverId: string;
  channelGroupId: string;
}

export function CategorySettingsView({
  serverId,
  channelGroupId,
}: CategorySettingsViewProps) {
  const isMobile = useMobile();
  const groups = useChannelGroupStore((s) => s.byServer[serverId]);
  const group = useMemo(
    () => groups?.find((g) => g.id === channelGroupId),
    [groups, channelGroupId],
  );
  const access = useServerAccess(serverId);

  if (!group) {
    return <SettingsNotice>This category no longer exists.</SettingsNotice>;
  }
  if (access.failed) return <AccessFailedNotice onRetry={access.retry} />;
  if (!access.loaded) return <SettingsNotice>Loading…</SettingsNotice>;

  const sections = visibleSections(CATEGORY_SECTIONS, { ...access, isMobile });

  return (
    <SettingsShell
      key={channelGroupId}
      title="Category Settings"
      navLabel="Category settings sections"
      sections={sections}
      renderSection={(s) =>
        renderCategorySettingsContent(s.id, serverId, channelGroupId, group)
      }
      empty={
        <SettingsNotice>
          You don’t have permission to change this category’s settings.
        </SettingsNotice>
      }
    />
  );
}

function renderCategorySettingsContent(
  section: CategorySectionId,
  serverId: string,
  channelGroupId: string,
  group: { name: string },
) {
  switch (section) {
    case 'overview':
      return (
        <CategoryOverviewSection
          serverId={serverId}
          channelGroupId={channelGroupId}
        />
      );
    case 'permissions':
      return (
        <ChannelOverrideEditor
          serverId={serverId}
          channelGroupId={channelGroupId}
        />
      );
    case 'danger':
      return (
        <DeleteByNameSection
          title="Delete Category"
          description={`Deletes the ${group.name} category. Its channels and their messages are kept; they move out of any category. This can’t be undone.`}
          name={group.name}
          inputId="confirm-delete-category"
          buttonLabel="Delete Category"
          errorFallback="Couldn’t delete the category."
          onDelete={async () => {
            await deleteChannelGroup(channelGroupId);
            closeCategoryPanes(channelGroupId);
          }}
        />
      );
  }
}
