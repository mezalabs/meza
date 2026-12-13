import { MenuSheet } from '../../menus/ObjectMenu.tsx';
import { CategoryMenu, ChannelMenu, DmMenu } from '../shell/SidebarMenus.tsx';
import { useNotifyUi } from './state.ts';

/**
 * A sidebar row's menu on a phone. Rows there are draggable, so holding one
 * opens this through the drag sensor (MobileChannelDnd) rather than the
 * row's own long-press.
 */
export function NotificationSheet() {
  const target = useNotifyUi((s) => s.sheet);
  const close = (open: boolean) => {
    if (!open) useNotifyUi.getState().openSheet(null);
  };
  return (
    <MenuSheet open={!!target} onOpenChange={close}>
      {target?.kind === 'channel' && (
        <ChannelMenu channelId={target.id} serverId={target.serverId} />
      )}
      {target?.kind === 'category' && (
        <CategoryMenu groupId={target.id} serverId={target.serverId} />
      )}
      {target?.kind === 'dm' && (
        <DmMenu
          channelId={target.id}
          name={target.name}
          group={target.group}
          otherUserId={target.userId}
        />
      )}
    </MenuSheet>
  );
}
