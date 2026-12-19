import type { SoundboardSound } from '@meza/core';
import {
  hasPermission,
  Permissions,
  useAuthStore,
  useChannelStore,
  useVoiceStore,
} from '@meza/core';
import { MegaphoneSimpleIcon } from '@phosphor-icons/react';
import * as Popover from '@radix-ui/react-popover';
import { useState } from 'react';
import { useViewerStanding } from '../../hooks/useViewerStanding.ts';
import { SoundboardPanel } from '../soundboard/SoundboardPanel.tsx';
import { SoundEditorDialog } from '../soundboard/SoundEditorDialog.tsx';

/**
 * The voice bar's soundboard button: the soundboard opens in a popover above
 * it, for the server of the call, with the editor behind its Add sound tile
 * and the edit pencil on the sounds this user may change.
 */
export function SoundboardButton({
  className,
  iconSize,
}: {
  className: string;
  iconSize: number;
}) {
  const userId = useAuthStore((s) => s.user?.id);
  const channelId = useVoiceStore((s) => s.channelId);
  const serverId = useChannelStore((s) =>
    channelId ? s.channelToServer[channelId] : undefined,
  );
  const standing = useViewerStanding(serverId ?? '');
  const canManageServer =
    !!serverId &&
    !!standing &&
    hasPermission(standing.permissions, Permissions.MANAGE_SOUNDBOARD);
  const [editor, setEditor] = useState<{ sound?: SoundboardSound } | null>(
    null,
  );

  return (
    <>
      <Popover.Root>
        <Popover.Trigger asChild>
          <button
            type="button"
            className={`${className} data-[state=open]:text-accent`}
            title="Soundboard"
            aria-label="Soundboard"
          >
            <MegaphoneSimpleIcon
              size={iconSize}
              weight="regular"
              aria-hidden="true"
            />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side="top"
            align="start"
            sideOffset={10}
            collisionPadding={12}
            aria-label="Soundboard"
            onInteractOutside={(e) => {
              // The editor dialog and its emoji picker sit outside the popover.
              if ((e.target as Element | null)?.closest('[role="dialog"]'))
                e.preventDefault();
            }}
            className="z-50 flex h-[min(32rem,calc(100dvh-6rem))] w-[26rem] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-xl border border-border bg-bg-overlay shadow-2xl data-[state=open]:animate-scale-in data-[state=closed]:animate-scale-out"
          >
            <SoundboardPanel
              serverId={serverId}
              onAddSound={() => setEditor({})}
              onEditSound={(sound) => setEditor({ sound })}
              canEdit={(s) =>
                s.serverId ? canManageServer : s.userId === userId
              }
              className="min-h-0 flex-1"
            />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <SoundEditorDialog
        open={!!editor}
        onOpenChange={(open) => !open && setEditor(null)}
        serverId={serverId}
        canManageServer={canManageServer}
        sound={editor?.sound}
      />
    </>
  );
}
