import { leaveServer, useServerStore } from '@meza/core';
import { useState } from 'react';
import {
  buttonStyles,
  ConfirmDialog,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { useSettingsNavigate } from './SettingsShell.tsx';

export function LeaveServerSection({
  serverId,
  isOwner,
}: {
  serverId: string;
  isOwner: boolean;
}) {
  const name = useServerStore(
    (s) => s.servers[serverId]?.name ?? 'this server',
  );
  const navigate = useSettingsNavigate();
  const [confirming, setConfirming] = useState(false);

  if (isOwner) {
    return (
      <SettingsPage
        title="Leave Server"
        description={`You own ${name}, so you can’t leave it. Transfer ownership to another member first, then leave; or delete the server.`}
      >
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => navigate('transfer')}
            className={buttonStyles.secondary}
          >
            Transfer ownership
          </button>
          <button
            type="button"
            onClick={() => navigate('delete')}
            className={buttonStyles.dangerGhost}
          >
            Delete server
          </button>
        </div>
      </SettingsPage>
    );
  }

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
        // Forgetting the server closes its screens and leaves it selected
        // for nobody (closeServerScreens in stores/tiling.ts).
        onConfirm={() => leaveServer(serverId)}
      />
    </SettingsPage>
  );
}
