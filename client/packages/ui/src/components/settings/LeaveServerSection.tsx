import { leaveServer, useChannelStore, useServerStore } from '@meza/core';
import { useState } from 'react';
import { useNavigationStore } from '../../stores/navigation.ts';
import { closeServerPanes } from '../../stores/tiling.ts';
import {
  buttonStyles,
  ConfirmDialog,
  SettingsPage,
} from './SettingsPrimitives.tsx';

export function LeaveServerSection({ serverId }: { serverId: string }) {
  const name = useServerStore(
    (s) => s.servers[serverId]?.name ?? 'this server',
  );
  const [confirming, setConfirming] = useState(false);

  return (
    <SettingsPage
      title="Leave Server"
      description={`You’ll stop seeing ${name}’s channels and messages. To come back, you’ll need a new invite.`}
    >
      <div>
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className={buttonStyles.danger}
        >
          Leave {name}
        </button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Leave ${name}?`}
        description={
          <p>
            You won’t be able to rejoin unless someone sends you a new invite.
            Your messages stay in the server.
          </p>
        }
        errorFallback="Couldn’t leave the server."
        confirmLabel="Leave server"
        onConfirm={async () => {
          const channelIds = (
            useChannelStore.getState().byServer[serverId] ?? []
          ).map((c) => c.id);
          await leaveServer(serverId);
          if (useNavigationStore.getState().selectedServerId === serverId) {
            useNavigationStore.getState().selectDMs();
          }
          closeServerPanes(serverId, channelIds);
        }}
      />
    </SettingsPage>
  );
}
