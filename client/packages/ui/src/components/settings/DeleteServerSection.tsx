import { deleteServer, useServerStore } from '@meza/core';
import { DeleteByNameSection } from './DeleteByNameSection.tsx';

/** Owner only. Deleting forgets the server here, which closes this page. */
export function DeleteServerSection({ serverId }: { serverId: string }) {
  const name = useServerStore((s) => s.servers[serverId]?.name ?? '');
  return (
    <DeleteByNameSection
      title="Delete Server"
      description={
        <>
          Deletes <strong>{name}</strong> for everyone: its channels, messages,
          roles, emoji and sounds. This can’t be undone. To keep the server
          going without you, transfer ownership instead.
        </>
      }
      name={name}
      inputId="delete-server-name"
      buttonLabel="Delete server"
      requirePassword
      onDelete={(password) =>
        deleteServer(serverId, { confirmName: name, password })
      }
      errorFallback="Couldn’t delete the server."
    />
  );
}
