import {
  type Attachment,
  getAppOrigin,
  getMediaURL,
  hasPermission,
  Permissions,
  setMemberRoles,
  useAuthStore,
  useInviteStore,
  useMemberStore,
  useReactionStore,
  useRoleStore,
  useServerStore,
  useToastStore,
} from '@meza/core';
import * as Dialog from '@radix-ui/react-dialog';
import type { ReactElement } from 'react';
import { useCoarsePointer } from '../../hooks/useCoarsePointer.ts';
import { resolveDisplayName } from '../../hooks/useDisplayName.ts';
import { useViewerStanding } from '../../hooks/useViewerStanding.ts';
import { copyText } from '../../menus/layout.ts';
import { MenuView } from '../../menus/MenuView.tsx';
import { openMenuDialog } from '../../menus/menuDialogs.tsx';
import { type MenuBody, ObjectMenu } from '../../menus/ObjectMenu.tsx';
import {
  attachmentMenu,
  emojiMenu,
  inviteFromUrl,
  linkMenu,
  reactionMenu,
  roleMenu,
} from '../../menus/objects.ts';
import { userServerFacts } from '../../menus/userFacts.ts';
import { useContentWarningStore } from '../../stores/contentWarnings.ts';
import { useDeveloperMode } from '../../stores/developerMode.ts';
import { useImageViewerStore } from '../../stores/imageViewer.ts';
import {
  openProfilePane,
  openServerSettingsPane,
} from '../../stores/tiling.ts';
import {
  decryptAttachmentBytes,
  downloadAttachment,
} from '../../utils/attachmentFile.ts';
import { roleColorHex } from '../../utils/color.ts';
import { toggleReaction } from '../../utils/reactions.ts';
import { ReactionsDialog } from './ReactionsDialog.tsx';
import { UserMenu } from './UserMenu.tsx';

const EMPTY: never[] = [];

/**
 * A menu on something inside a message, on desktop. On touch, holding a
 * message opens the message's own actions, so these stay out of the way.
 */
export function InnerMenu<P extends object>({
  body,
  props,
  children,
}: {
  body: MenuBody<P>;
  props: P;
  children: ReactElement;
}) {
  const touch = useCoarsePointer();
  return (
    <ObjectMenu body={body} props={props} disabled={touch}>
      {children}
    </ObjectMenu>
  );
}

// ---- Links ----

export interface LinkMenuProps {
  href: string;
}

export function LinkMenu({ href }: LinkMenuProps) {
  const invite = inviteFromUrl(href, getAppOrigin());
  return (
    <MenuView
      entries={linkMenu({ invite: !!invite })}
      title={href}
      onSelect={(id) => {
        if (id === 'join' && invite) {
          // The sidebar opens the join dialog for a pending code.
          const store = useInviteStore.getState();
          store.setInviteSecret(invite.secret ?? null);
          store.setPendingCode(invite.code);
        }
        if (id === 'open') window.open(href, '_blank', 'noopener,noreferrer');
        if (id === 'copy-link') copyText(href);
      }}
    />
  );
}

// ---- Attachments ----

export interface AttachmentMenuProps {
  attachment: Attachment;
  /** The message's previewable attachments, as the viewer's gallery. */
  gallery: Attachment[];
  channelId: string;
  kind: 'image' | 'video' | 'file';
}

async function fetchMedia(id: string): Promise<Blob> {
  const res = await fetch(getMediaURL(id));
  if (!res.ok) throw new Error(`media fetch failed: ${res.status}`);
  return res.blob();
}

/** PNG is the one image type every browser's clipboard takes. */
async function attachmentAsPng(
  attachment: Attachment,
  channelId: string,
): Promise<Blob> {
  const source =
    attachment.encryptedKey.length > 0
      ? new Blob(
          [(await decryptAttachmentBytes(channelId, attachment)) as BlobPart],
          { type: attachment.contentType },
        )
      : await fetchMedia(attachment.id);
  const bitmap = await createImageBitmap(source);
  const canvas = document.createElement('canvas');
  try {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d canvas');
    ctx.drawImage(bitmap, 0, 0);
  } finally {
    bitmap.close();
  }
  const png = await new Promise<Blob | null>((r) =>
    canvas.toBlob(r, 'image/png'),
  );
  if (!png) throw new Error('could not encode the image');
  return png;
}

/**
 * Must run synchronously in the select handler. Safari lets a clipboard write
 * through only while the click's user activation lasts, and that is gone by
 * the time decryption and encoding finish. So the write starts now, with the
 * PNG still a promise, which Safari, Chrome and Electron all wait on.
 */
function copyImage(attachment: Attachment, channelId: string) {
  const failed = (err: unknown) => {
    console.warn('[menu] copy image failed:', err);
    useToastStore.getState().addToast("Couldn't copy the image.", 'error');
  };
  const png = attachmentAsPng(attachment, channelId);
  // Its failure reaches the user through write's rejection.
  png.catch(() => {});
  try {
    navigator.clipboard
      .write([new ClipboardItem({ 'image/png': png })])
      .then(
        () => useToastStore.getState().addToast('Image copied.', 'info'),
        failed,
      );
  } catch (err) {
    failed(err);
  }
}

export function AttachmentMenu({
  attachment,
  gallery,
  channelId,
  kind,
}: AttachmentMenuProps) {
  const devMode = useDeveloperMode((s) => s.enabled);
  const hidden = useContentWarningStore(
    (s) => attachment.isSpoiler && !s.isSpoilerRevealed(attachment.id),
  );
  const index = gallery.findIndex((a) => a.id === attachment.id);
  return (
    <MenuView
      entries={attachmentMenu({
        kind,
        viewable: index >= 0,
        hidden,
        devMode,
      })}
      title={attachment.filename}
      onSelect={(id) => {
        switch (id) {
          case 'reveal':
            return useContentWarningStore
              .getState()
              .revealSpoiler(attachment.id);
          case 'view':
            return useImageViewerStore
              .getState()
              .openViewer(gallery, index, channelId);
          case 'download':
            return downloadAttachment(channelId, attachment);
          case 'copy-image':
            return copyImage(attachment, channelId);
          case 'copy-id':
            return copyText(attachment.id);
        }
      }}
    />
  );
}

// ---- Reactions ----

export interface ReactionMenuProps {
  emoji: string;
  channelId: string;
  messageId: string;
  serverId?: string;
}

export function ReactionMenu({
  emoji,
  channelId,
  messageId,
  serverId,
}: ReactionMenuProps) {
  const mine = useReactionStore(
    (s) => !!s.byMessage[messageId]?.find((g) => g.emoji === emoji)?.me,
  );
  return (
    <MenuView
      entries={reactionMenu({ mine })}
      onSelect={(id) => {
        if (id === 'toggle') toggleReaction(channelId, messageId, emoji, mine);
        if (id === 'who')
          openMenuDialog((close) => (
            <ReactionsDialog
              messageId={messageId}
              serverId={serverId}
              initialEmoji={emoji}
              open
              onOpenChange={(o) => !o && close()}
            />
          ));
      }}
    />
  );
}

// ---- Custom emoji ----

export interface EmojiMenuProps {
  emojiId: string;
  name: string;
}

export function EmojiMenu({ emojiId, name }: EmojiMenuProps) {
  const devMode = useDeveloperMode((s) => s.enabled);
  return (
    <MenuView
      entries={emojiMenu({ devMode })}
      title={`:${name}:`}
      onSelect={(id) => {
        if (id === 'copy-name') copyText(`:${name}:`);
        if (id === 'copy-id') copyText(emojiId);
      }}
    />
  );
}

// ---- Roles ----

export interface RoleMenuProps {
  roleId: string;
  serverId: string;
  /** On a member's profile: the member it can be taken from. */
  memberId?: string;
}

export function RoleMenu({ roleId, serverId, memberId }: RoleMenuProps) {
  const devMode = useDeveloperMode((s) => s.enabled);
  const viewerId = useAuthStore((s) => s.user?.id) ?? '';
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);
  const members = useMemberStore((s) => s.byServer[serverId] ?? EMPTY);
  const roles = useRoleStore((s) => s.byServer[serverId] ?? EMPTY);
  const standing = useViewerStanding(serverId);
  const role = roles.find((r) => r.id === roleId);
  const viewer = members.find((m) => m.userId === viewerId);
  const target = memberId
    ? members.find((m) => m.userId === memberId)
    : undefined;
  if (!role) return null;

  const canEdit =
    !!standing &&
    hasPermission(standing.permissions, Permissions.MANAGE_ROLES) &&
    standing.position > role.position;

  // The same rule the user menu's Roles checkboxes follow.
  let removal:
    | { allowed: true }
    | { allowed: false; reason: string }
    | undefined;
  if (target && viewer) {
    const facts = userServerFacts({
      serverId,
      ownerId,
      viewerId,
      viewerRoleIds: viewer.roleIds,
      targetId: target.userId,
      targetRoleIds: target.roleIds,
      roles: roles.map((r) => ({
        id: r.id,
        name: r.name,
        permissions: r.permissions,
        position: r.position,
      })),
    });
    const choice = facts.roles?.find((r) => r.id === roleId);
    if (choice)
      removal = choice.disabledReason
        ? { allowed: false, reason: choice.disabledReason }
        : { allowed: true };
  }

  function select(id: string) {
    if (!role) return;
    switch (id) {
      case 'members':
        return openMenuDialog((close) => (
          <RoleMembersDialog
            serverId={serverId}
            roleId={roleId}
            onClose={close}
          />
        ));
      case 'edit':
        return openServerSettingsPane(serverId, 'roles');
      case 'copy-name':
        return copyText(role.name);
      case 'copy-id':
        return copyText(roleId);
      case 'remove': {
        if (!target) return;
        const next = target.roleIds.filter(
          (r) => r !== roleId && r !== serverId,
        );
        setMemberRoles(serverId, target.userId, next).catch(() =>
          useToastStore
            .getState()
            .addToast(`Couldn't remove ${role.name}.`, 'error'),
        );
      }
    }
  }

  return (
    <MenuView
      entries={roleMenu({ canEdit, removal, devMode })}
      title={role.name}
      onSelect={select}
    />
  );
}

function RoleMembersDialog({
  serverId,
  roleId,
  onClose,
}: {
  serverId: string;
  roleId: string;
  onClose: () => void;
}) {
  const role = useRoleStore((s) =>
    s.byServer[serverId]?.find((r) => r.id === roleId),
  );
  const members = useMemberStore((s) => s.byServer[serverId] ?? EMPTY);
  const withRole = members
    .filter((m) => m.roleIds.includes(roleId))
    .map((m) => ({
      userId: m.userId,
      name: m.nickname || resolveDisplayName(m.userId, serverId),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[70vh] w-full max-w-sm -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl bg-bg-elevated p-4 shadow-lg animate-scale-in">
          <Dialog.Title className="flex items-center gap-2 text-lg font-semibold text-text">
            {role?.color ? (
              <span
                className="inline-block h-3 w-3 rounded-full"
                style={{ backgroundColor: roleColorHex(role.color) }}
                aria-hidden="true"
              />
            ) : null}
            {role?.name ?? 'Role'}
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-xs text-text-muted">
            {withRole.length === 1 ? '1 member' : `${withRole.length} members`}
          </Dialog.Description>
          <ul className="mt-3 flex flex-col overflow-y-auto">
            {withRole.map((m) => (
              <li key={m.userId}>
                <button
                  type="button"
                  className="w-full rounded-md px-2 py-1.5 text-left text-sm text-text hover:bg-bg-surface"
                  onClick={() => {
                    onClose();
                    openProfilePane(m.userId);
                  }}
                >
                  {m.name}
                </button>
              </li>
            ))}
          </ul>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ---- Mentions ----

/** A user mention gets the person's menu; a role mention, the role's. */
export function MentionMenu({
  type,
  id,
  serverId,
  children,
}: {
  type: 'user' | 'role' | 'everyone';
  id?: string;
  serverId?: string;
  children: ReactElement;
}) {
  if (type === 'user' && id)
    return (
      <InnerMenu body={UserMenu} props={{ userId: id, serverId }}>
        {children}
      </InnerMenu>
    );
  if (type === 'role' && id && serverId)
    return (
      <InnerMenu body={RoleMenu} props={{ roleId: id, serverId }}>
        {children}
      </InnerMenu>
    );
  return children;
}
