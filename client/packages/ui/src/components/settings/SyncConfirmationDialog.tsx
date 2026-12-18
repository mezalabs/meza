import { syncConfirmCopy } from './permissionCopy.ts';
import { ConfirmDialog } from './SettingsPrimitives.tsx';

interface SyncConfirmationDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** Reject with a readable Error to keep the dialog open and show it. */
  onConfirm: () => Promise<void>;
  channelName: string;
  categoryName: string;
  overrideCount: number;
}

export function SyncConfirmationDialog({
  isOpen,
  onClose,
  onConfirm,
  channelName,
  categoryName,
  overrideCount,
}: SyncConfirmationDialogProps) {
  const copy = syncConfirmCopy({ channelName, categoryName, overrideCount });
  return (
    <ConfirmDialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={copy.title}
      description={<p>{copy.body}</p>}
      confirmLabel="Match category"
      tone={copy.destructive ? 'danger' : 'primary'}
      onConfirm={onConfirm}
    />
  );
}
