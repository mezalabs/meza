import type { Attachment, MessageState } from '@meza/core';
import {
  ackMessage,
  backfillChannel,
  buildMessageContent,
  decryptAndUpdateMessages,
  decryptFetchedMessages,
  editMessage,
  encryptMessage,
  formatRelativeTime,
  getMessages,
  getMessagesByIDs,
  getPublicKeys,
  getReactions,
  hideKeyboard,
  isSessionReady,
  listEmojis,
  listMembers,
  listRoles,
  listUserEmojis,
  MessageType,
  onKeyboardWillShow,
  safeParseMessageText,
  toISO,
  useAuthStore,
  useChannelStore,
  useEmojiStore,
  useGatewayStore,
  useMemberStore,
  useMessageStore,
  usePinStore,
  useReadStateStore,
  useRoleStore,
  useUsersStore,
} from '@meza/core';
import {
  ArrowBendUpLeftIcon,
  CopyIcon,
  DotsThreeIcon,
  LockKeyIcon,
  PencilSimpleIcon,
  PushPinIcon,
  SmileyIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { ProsemirrorAdapterProvider } from '@prosemirror-adapter/react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import {
  Fragment,
  lazy,
  memo,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useCanManageMessages } from '../../hooks/useCanManageMessages.ts';
import { useChannelEncryption } from '../../hooks/useChannelEncryption.ts';
import { useCoarsePointer } from '../../hooks/useCoarsePointer.ts';
import { useDisplayColor } from '../../hooks/useDisplayColor.ts';
import { useDisplayName } from '../../hooks/useDisplayName.ts';
import { useKeyboardHeight } from '../../hooks/useKeyboardHeight.ts';
import { useLongPress } from '../../hooks/useLongPress.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { MenuSheet, MoreMenu, ObjectMenu } from '../../menus/ObjectMenu.tsx';
import { useContentWarningStore } from '../../stores/contentWarnings.ts';
import { openProfilePane } from '../../stores/tiling.ts';
import { toggleReaction } from '../../utils/reactions.ts';
import { ProfilePopoverCard } from '../profile/ProfilePopoverCard.tsx';
import { Avatar } from '../shared/Avatar.tsx';
import { MarkdownRenderer } from '../shared/MarkdownRenderer.tsx';
import { ReportModal } from '../shared/ReportModal.tsx';
import { stripMarkdown } from '../shared/stripMarkdown.ts';
import { parseRenderableContent } from '../spaces/renderableContent.ts';
import { SpaceRefCards } from '../spaces/SpaceRefCard.tsx';
import { useChatSpaceDrop } from '../spaces/spaceDrag.tsx';
import { AttachmentRenderer } from './AttachmentRenderer.tsx';
import { ContentWarningInterstitial } from './ContentWarningInterstitial.tsx';
import type { ComposerEditorHandle } from './composer/schema.ts';
import { DeleteMessageDialog } from './DeleteMessageDialog.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';
import { LinkPreviewCard } from './LinkPreviewCard.tsx';
import { MemberList } from './MemberList.tsx';
import { MessageComposer } from './MessageComposer.tsx';
import { MessageMenu, type MessageMenuProps } from './MessageMenu.tsx';
import { MobileEmojiPanel } from './MobileEmojiPanel.tsx';
import { messageActions } from './messageActions.ts';
import { type Focusable, neighborMessageRow } from './messageFocus.ts';
import { UserMenu } from './UserMenu.tsx';

const ComposerEditor = lazy(() =>
  import('./composer/ComposerEditor.tsx').then((m) => ({
    default: m.ComposerEditor,
  })),
);

import { PinnedMessagesPanel } from './PinnedMessagesPanel.tsx';
import { QuickReactionBar } from './QuickReactionBar.tsx';
import { ReactionBar } from './ReactionBar.tsx';
import { ReactionsDialog } from './ReactionsDialog.tsx';
import { GroupedJoinMessage, SystemMessage } from './SystemMessage.tsx';
import { TypingIndicator } from './TypingIndicator.tsx';
import { WebhookMessage } from './WebhookMessage.tsx';
import {
  continuesWebhookGroup,
  parseWebhookContent,
} from './webhookContent.ts';

type Message = MessageState['byChannel'][string][number];

const EMPTY_MESSAGES: Message[] = [];

/** 30 minutes in seconds — join messages within this window are grouped. */
const JOIN_GROUP_WINDOW_SECS = 30 * 60;

function parseJoinUserId(raw: Uint8Array): string | null {
  try {
    const obj = JSON.parse(new TextDecoder().decode(raw));
    return typeof obj?.user_id === 'string' ? obj.user_id : null;
  } catch {
    return null;
  }
}

/**
 * Groups consecutive MEMBER_JOIN messages within 30 minutes of each other.
 * Returns a map from the first message ID in each group to the list of user IDs,
 * and a set of message IDs that should be hidden (absorbed into a group).
 */
function groupJoinMessages(messages: Message[]): {
  joinGroups: Map<
    string,
    { userIds: string[]; lastCreatedAt: Message['createdAt'] }
  >;
  hiddenIds: Set<string>;
} {
  const joinGroups = new Map<
    string,
    { userIds: string[]; lastCreatedAt: Message['createdAt'] }
  >();
  const hiddenIds = new Set<string>();

  let groupStartIdx = -1;

  for (let i = 0; i <= messages.length; i++) {
    const msg = messages[i];
    const isJoin = msg?.type === MessageType.MEMBER_JOIN;

    // Check if this join is within 30 min of the previous message in the group
    let withinWindow = false;
    if (isJoin && groupStartIdx >= 0) {
      const prevMsg = messages[i - 1];
      const prevSecs = prevMsg?.createdAt
        ? Number(prevMsg.createdAt.seconds)
        : 0;
      const curSecs = msg.createdAt ? Number(msg.createdAt.seconds) : 0;
      withinWindow = Math.abs(curSecs - prevSecs) <= JOIN_GROUP_WINDOW_SECS;
    }

    if (isJoin && (groupStartIdx < 0 || withinWindow)) {
      // Start or continue a group
      if (groupStartIdx < 0) groupStartIdx = i;
    } else {
      // End current group (if any)
      if (groupStartIdx >= 0) {
        const groupEnd = i; // exclusive
        const groupSize = groupEnd - groupStartIdx;
        if (groupSize >= 2) {
          const firstMsg = messages[groupStartIdx];
          const userIds: string[] = [];
          let lastCreatedAt = firstMsg.createdAt;
          for (let j = groupStartIdx; j < groupEnd; j++) {
            const uid = parseJoinUserId(messages[j].encryptedContent);
            if (uid) userIds.push(uid);
            if (j > groupStartIdx) {
              hiddenIds.add(messages[j].id);
            }
            lastCreatedAt = messages[j].createdAt;
          }
          if (userIds.length >= 2) {
            joinGroups.set(firstMsg.id, { userIds, lastCreatedAt });
          }
        }
        groupStartIdx = -1;
      }
      // If current message is a join (but didn't continue), start new group
      if (isJoin) {
        groupStartIdx = i;
      }
    }
  }

  return { joinGroups, hiddenIds };
}

/** Scroll to a message element and apply a brief highlight animation. */
function highlightAndScroll(
  scrollContainer: HTMLElement,
  messageId: string,
  highlightRef: React.MutableRefObject<{ el: Element; timer: number } | null>,
) {
  const el = scrollContainer.querySelector(`[data-message-id="${messageId}"]`);
  if (!el) return;

  // Clean up previous highlight
  if (highlightRef.current) {
    highlightRef.current.el.classList.remove('highlight-flash');
    clearTimeout(highlightRef.current.timer);
  }

  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('highlight-flash');
  const timer = window.setTimeout(() => {
    el.classList.remove('highlight-flash');
    highlightRef.current = null;
  }, 2000);
  highlightRef.current = { el, timer };
}

interface ChannelViewProps {
  channelId: string;
  showMembers?: boolean;
  showPins?: boolean;
  serverId?: string;
  onTogglePins?: () => void;
}

export function ChannelView({
  channelId,
  showMembers,
  showPins,
  serverId,
  onTogglePins,
}: ChannelViewProps) {
  const messages = useMessageStore(
    (s) => s.byChannel[channelId] ?? EMPTY_MESSAGES,
  );
  const { joinGroups, hiddenIds } = useMemo(
    () => groupJoinMessages(messages),
    [messages],
  );
  const isLoading = useMessageStore((s) => !!s.isLoading[channelId]);
  const error = useMessageStore((s) => s.error[channelId]);
  const viewMode = useMessageStore((s) => s.viewMode[channelId] ?? 'live');
  const currentUser = useAuthStore((s) => s.user);
  const scrollRef = useRef<HTMLDivElement>(null);
  const wasNearBottomRef = useRef(true);
  const lastAckedIdRef = useRef<string | null>(null);
  // Ref to the "New Activity" divider, used to detect when all unread
  // messages are visible on screen so the floating indicator can auto-dismiss.
  const unreadDividerRef = useRef<HTMLDivElement>(null);
  const autoDismissTimerRef = useRef<number | null>(null);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const reconnectCount = useGatewayStore((s) => s.reconnectCount);
  const needsEncryption = true; // Universal E2EE: all channels encrypted
  const channelEncryption = useChannelEncryption(channelId);
  const keysAvailable = channelEncryption.isEncrypted;
  const hasEmojis = useEmojiStore((s) =>
    serverId ? !!s.byServer[serverId] : true,
  );
  const isServerEmojiCached = useEmojiStore((s) =>
    serverId ? !!s.cachedServerIds[serverId] : false,
  );
  const hasMembers = useMemberStore((s) =>
    serverId ? !!s.byServer[serverId] : true,
  );
  const hasRoles = useRoleStore((s) =>
    serverId ? !!s.byServer[serverId] : true,
  );

  // Compute whether the current user can manage (delete) other users' messages
  const canManageMessages = useCanManageMessages(
    serverId,
    channelId,
    currentUser?.id,
  );

  // Mobile emoji panel state
  const isMobile = useMobile();
  const [mobileEmojiOpen, setMobileEmojiOpen] = useState(false);
  const keyboardHeightRef = useKeyboardHeight(mobileEmojiOpen);
  // Height of the spacer kept visible while the keyboard animates in
  // after closing the emoji panel (prevents layout jump).
  const [transitionHeight, setTransitionHeight] = useState(0);

  // Clear transition spacer when the keyboard appears (or after timeout)
  useEffect(() => {
    if (transitionHeight === 0) return;
    const unsub = onKeyboardWillShow(() => setTransitionHeight(0));
    const timeout = setTimeout(() => setTransitionHeight(0), 400);
    return () => {
      unsub?.();
      clearTimeout(timeout);
    };
  }, [transitionHeight]);

  // Ref to the composer's insertEmoji callback (set by MessageComposer)
  const insertEmojiRef = useRef<((text: string) => void) | null>(null);
  // The composer's focus, while it is mounted (set by MessageComposer)
  const composerFocusRef = useRef<Focusable | null>(null);

  const handleMobileEmojiToggle = useCallback(() => {
    setMobileEmojiOpen((prev) => {
      if (!prev) {
        // Opening picker: dismiss keyboard and blur editor so that
        // tapping the composer later triggers a fresh focus + keyboard.
        setTransitionHeight(0);
        hideKeyboard();
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
      }
      return !prev;
    });
  }, []);

  // Close emoji panel when transitioning to keyboard (e.g. tapping composer).
  // Keeps a spacer at the panel height until the keyboard animates in.
  const handleMobileEmojiClose = useCallback(() => {
    setTransitionHeight(keyboardHeightRef.current);
    setMobileEmojiOpen(false);
  }, [keyboardHeightRef]);

  const handleMobileEmojiSelect = useCallback((text: string) => {
    insertEmojiRef.current?.(text);
  }, []);

  const handleMobileSearchFocusChange = useCallback((focused: boolean) => {
    if (!focused) {
      // Search blurred: hide keyboard, keep picker open
      hideKeyboard();
    }
    // When focused, keyboard shows natively via the input focus
  }, []);

  // Close emoji panel when switching channels
  // biome-ignore lint/correctness/useExhaustiveDependencies: channelId is an intentional trigger dependency
  useEffect(() => {
    setMobileEmojiOpen(false);
  }, [channelId]);

  // Track this channel as "viewed" so notification sounds and unread
  // increments are suppressed while the pane is mounted.
  useEffect(() => {
    useGatewayStore.getState().addViewedChannel(channelId);
    return () => useGatewayStore.getState().removeViewedChannel(channelId);
  }, [channelId]);

  // Periodic tick to refresh relative timestamps (every 60s)
  const [timeTick, setTimeTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTimeTick((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  // Jump-to-message refs
  const jumpTargetRef = useRef<string | null>(null);
  const highlightRef = useRef<{ el: Element; timer: number } | null>(null);
  const jumpGeneration = useRef(0);
  const [_scrollTick, setScrollTick] = useState(0);

  // Single-edit-at-a-time management
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [pendingEditId, setPendingEditId] = useState<string | null>(null);
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);
  const editDirtyRef = useRef(false);

  const setEditDirty = useCallback((dirty: boolean) => {
    editDirtyRef.current = dirty;
  }, []);

  const requestEdit = useCallback(
    (messageId: string) => {
      if (
        editingMessageId &&
        editingMessageId !== messageId &&
        editDirtyRef.current
      ) {
        setPendingEditId(messageId);
        setDiscardDialogOpen(true);
      } else {
        setEditingMessageId(messageId);
      }
    },
    [editingMessageId],
  );

  const cancelEdit = useCallback(() => {
    editDirtyRef.current = false;
    setEditingMessageId(null);
  }, []);

  // Cancel edit on Escape (document-level, but not when discard dialog is open)
  useEffect(() => {
    if (!editingMessageId || discardDialogOpen) return;
    function handleKeyDown(e: globalThis.KeyboardEvent) {
      // An open dialog or menu dismissing itself claims the Escape (Radix
      // marks it defaultPrevented); it is not also meant for the editor.
      if (e.key === 'Escape' && !e.defaultPrevented) {
        if (editDirtyRef.current) {
          setPendingEditId(null);
          setDiscardDialogOpen(true);
        } else {
          setEditingMessageId(null);
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [editingMessageId, discardDialogOpen]);

  // Reset acked ref when switching channels
  // biome-ignore lint/correctness/useExhaustiveDependencies: channelId triggers reset on channel switch
  useEffect(() => {
    lastAckedIdRef.current = null;
  }, [channelId]);

  // Snapshot the last-read message ID and unread count when entering a channel
  // so the "New Activity" divider and floating unread indicator stay stable
  // until the user navigates away, presses Escape, or clicks the indicator.
  // Combined into a single object to prevent desync between anchor and count.
  const [unreadSnapshot, setUnreadSnapshot] = useState<{
    anchor: string;
    count: number;
  } | null>(null);
  useEffect(() => {
    const rs = useReadStateStore.getState().byChannel[channelId];
    if (rs && rs.unreadCount > 0 && rs.lastReadMessageId) {
      setUnreadSnapshot({
        anchor: rs.lastReadMessageId,
        count: rs.unreadCount,
      });
    } else {
      setUnreadSnapshot(null);
    }
  }, [channelId]);

  // Escape clears the "New Activity" divider and floating indicator
  // (when not editing a message)
  useEffect(() => {
    if (!unreadSnapshot || editingMessageId) return;
    function handleKeyDown(e: globalThis.KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        setUnreadSnapshot(null);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [unreadSnapshot, editingMessageId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectCount is an intentional trigger to re-fetch after gateway reconnect
  useEffect(() => {
    if (!isAuthenticated) return;
    let ignore = false;
    getMessages(channelId)
      .then(async (res) => {
        if (ignore || !res?.messages.length) return;
        const ids = res.messages.map((m: { id: string }) => m.id);
        getReactions(channelId, ids).catch(() => {});
        // Background-index historical messages for local search
        backfillChannel(channelId).catch(() => {});

        // Decrypt historical messages (a no-op for plaintext ones). Copies
        // this device already decrypted were kept by the store.
        if (!ignore) await decryptFetchedMessages(channelId, res.messages);
      })
      .catch(() => {
        if (!ignore) {
          /* error already set in store */
        }
      });
    return () => {
      ignore = true;
    };
  }, [channelId, isAuthenticated, reconnectCount]);

  // Re-decrypt historical messages once channel keys become available.
  // Handles the case where keys arrive after messages were already fetched
  // (e.g., key distribution from channel creator hadn't completed yet).
  // Uses batched update to avoid per-message re-renders.
  useEffect(() => {
    if (!keysAvailable || !needsEncryption || !channelId) return;
    const messages = useMessageStore.getState().byChannel[channelId] ?? [];
    const encrypted = messages.filter(
      (m: { keyVersion: number }) => m.keyVersion > 0,
    );
    if (encrypted.length === 0) return;

    let cancelled = false;
    (async () => {
      const authorIds = [
        ...new Set(encrypted.map((m: { authorId: string }) => m.authorId)),
      ] as string[];
      let pubKeys: Record<string, Uint8Array> = {};
      try {
        pubKeys = await getPublicKeys(authorIds);
      } catch {
        return;
      }
      if (!cancelled) {
        await decryptAndUpdateMessages(channelId, encrypted, pubKeys);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [keysAvailable, channelId]);

  // Fetch server emojis so MarkdownRenderer can resolve emoji tags in messages.
  // If data came from cache, still fetch from API (stale-while-revalidate).
  useEffect(() => {
    if (!isAuthenticated || !serverId) return;
    if (!hasEmojis || isServerEmojiCached) {
      listEmojis(serverId).catch(() => {});
    }
  }, [serverId, isAuthenticated, hasEmojis, isServerEmojiCached]);

  // Fetch personal emojis so MarkdownRenderer can resolve personal emoji tags.
  const hasPersonalEmojis = useEmojiStore((s) => s.personal !== null);
  const isPersonalEmojiCached = useEmojiStore((s) => s.personalFromCache);
  useEffect(() => {
    if (!isAuthenticated) return;
    if (!hasPersonalEmojis || isPersonalEmojiCached) {
      listUserEmojis().catch(() => {});
    }
  }, [isAuthenticated, hasPersonalEmojis, isPersonalEmojiCached]);

  // Fetch server members so MessageItem can resolve author display names.
  useEffect(() => {
    if (!isAuthenticated || !serverId || hasMembers) return;
    listMembers(serverId).catch(() => {});
  }, [serverId, isAuthenticated, hasMembers]);

  // Fetch server roles so MentionAutocomplete and MentionBadge can resolve roles.
  useEffect(() => {
    if (!isAuthenticated || !serverId || hasRoles) return;
    listRoles(serverId).catch(() => {});
  }, [serverId, isAuthenticated, hasRoles]);

  // Ack the latest message when the user is at the bottom of the scroll
  const ackLatest = useCallback(() => {
    if (!isAuthenticated || !messages.length) return;
    const lastMsg = messages[messages.length - 1];
    if (!lastMsg || lastAckedIdRef.current === lastMsg.id) return;
    lastAckedIdRef.current = lastMsg.id;
    useReadStateStore.getState().updateReadState(channelId, lastMsg.id, 0);
    ackMessage(channelId, lastMsg.id).catch(() => {});
  }, [channelId, isAuthenticated, messages]);

  // When new messages arrive and user is at bottom, auto-ack
  useEffect(() => {
    if (wasNearBottomRef.current && messages.length > 0) {
      ackLatest();
    }
  }, [messages.length, ackLatest]);

  const clearAutoDismissTimer = useCallback(() => {
    if (autoDismissTimerRef.current !== null) {
      clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = null;
    }
  }, []);

  // True when the "New Activity" divider is within the scroll viewport. The
  // list opens pinned to the bottom, so the newest unread are already on screen
  // and the divider only comes into view once the user has caught up to where
  // they left off — either because every new message fit at once, or because
  // they scrolled up through a longer run to reach it. Either way, by this point
  // they've seen all the new messages.
  const unreadDividerVisible = useCallback(() => {
    const el = scrollRef.current;
    const divider = unreadDividerRef.current;
    if (!el || !divider) return false;
    const containerRect = el.getBoundingClientRect();
    const dividerRect = divider.getBoundingClientRect();
    return (
      dividerRect.bottom > containerRect.top &&
      dividerRect.top < containerRect.bottom
    );
  }, []);

  // Auto-dismiss the floating unread indicator once the user has seen all the
  // new messages (i.e. reached the unread divider). We require the condition to
  // hold for 500ms so a quick scroll past doesn't dismiss it prematurely.
  const maybeAutoDismissUnread = useCallback(() => {
    if (!unreadSnapshot) {
      clearAutoDismissTimer();
      return;
    }
    if (unreadDividerVisible()) {
      if (autoDismissTimerRef.current === null) {
        autoDismissTimerRef.current = window.setTimeout(() => {
          autoDismissTimerRef.current = null;
          // Re-check in case the view scrolled during the delay.
          if (unreadDividerVisible()) setUnreadSnapshot(null);
        }, 500);
      }
    } else {
      clearAutoDismissTimer();
    }
  }, [unreadSnapshot, unreadDividerVisible, clearAutoDismissTimer]);

  // Re-evaluate auto-dismiss after the list renders / scroll settles (initial
  // load, new messages, snapshot changes). Cleanup cancels any pending timer so
  // it never fires for a stale channel or after the snapshot is gone.
  // biome-ignore lint/correctness/useExhaustiveDependencies: messages is an intentional trigger to re-check visibility once the updated list has rendered
  useEffect(() => {
    maybeAutoDismissUnread();
    return clearAutoDismissTimer;
  }, [messages, maybeAutoDismissUnread, clearAutoDismissTimer]);

  // Batch-fetch missing parent messages for reply previews
  const fetchedParentsRef = useRef(new Set<string>());
  useEffect(() => {
    const byId = useMessageStore.getState().byId[channelId];
    const missing: string[] = [];
    for (const msg of messages) {
      if (
        msg.replyToId &&
        !byId?.[msg.replyToId] &&
        !fetchedParentsRef.current.has(msg.replyToId)
      ) {
        missing.push(msg.replyToId);
      }
    }
    if (missing.length === 0) return;
    // Mark as fetching to prevent duplicate requests
    for (const id of missing) {
      fetchedParentsRef.current.add(id);
    }
    getMessagesByIDs({ channelId, messageIds: missing })
      .then((fetched) => {
        // Add fetched messages to byId without adding to byChannel (they're out of order)
        const store = useMessageStore.getState();
        for (const msg of fetched) {
          if (!store.byId[channelId]?.[msg.id]) {
            // Directly update byId via the store's set
            useMessageStore.setState((state) => {
              if (!state.byId[channelId]) {
                state.byId[channelId] = {};
              }
              state.byId[channelId][msg.id] = msg;
            });
          }
        }
      })
      .catch(() => {
        // Remove from fetched set so they can be retried
        for (const id of missing) {
          fetchedParentsRef.current.delete(id);
        }
      });
  }, [channelId, messages]);

  // Clear reply state on channel switch (Phase 5e)
  const prevChannelRef = useRef(channelId);
  useEffect(() => {
    if (prevChannelRef.current !== channelId) {
      useMessageStore.getState().setReplyingTo(prevChannelRef.current, null);
      prevChannelRef.current = channelId;
      fetchedParentsRef.current = new Set();
    }
  }, [channelId]);

  // Reset scroll-to-bottom intent on channel switch.
  // Must be useLayoutEffect so it fires BEFORE the auto-scroll
  // useLayoutEffect below which checks wasNearBottomRef.
  // biome-ignore lint/correctness/useExhaustiveDependencies: channelId triggers reset on channel switch
  useLayoutEffect(() => {
    wasNearBottomRef.current = true;
  }, [channelId]);

  // Auto-scroll to bottom on new messages or content changes (e.g. decryption
  // resolving placeholder → real text), or scroll to a jump target.
  // biome-ignore lint/correctness/useExhaustiveDependencies: _scrollTick is an intentional trigger to re-run this effect when scrollToMessage is called; messages triggers it when decryption updates content heights
  useLayoutEffect(() => {
    if (jumpTargetRef.current && scrollRef.current) {
      highlightAndScroll(
        scrollRef.current,
        jumpTargetRef.current,
        highlightRef,
      );
      jumpTargetRef.current = null;
      return;
    }
    if (wasNearBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, _scrollTick]);

  const scrollToMessage = useCallback(
    async (messageId: string) => {
      const gen = ++jumpGeneration.current;
      const msgStore = useMessageStore.getState();

      // Case 1: Message already loaded
      if (msgStore.byId[channelId]?.[messageId]) {
        if (gen !== jumpGeneration.current) return;
        jumpTargetRef.current = messageId;
        setScrollTick((t) => t + 1);
        return;
      }

      // Case 2: Fetch around target
      const res = await getMessages(channelId, { around: messageId });
      if (gen !== jumpGeneration.current) return;
      // The window was just replaced with raw history; decrypt it.
      await decryptFetchedMessages(channelId, res.messages);
      if (gen !== jumpGeneration.current) return;

      if (res.messages.some((m: { id: string }) => m.id === messageId)) {
        msgStore.setViewMode(channelId, 'historical');
        jumpTargetRef.current = messageId;
        setScrollTick((t) => t + 1);
      }
    },
    [channelId],
  );

  const handleReply = useCallback(
    (msg: Message) => {
      useMessageStore.getState().setReplyingTo(channelId, msg);
    },
    [channelId],
  );

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const threshold = 100;
    const nearBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
    wasNearBottomRef.current = nearBottom;
    if (nearBottom) ackLatest();
    maybeAutoDismissUnread();
  }

  // Channel-level content warning gate
  const channel = useChannelStore((s) =>
    serverId
      ? s.byServer[serverId]?.find((c) => c.id === channelId)
      : undefined,
  );
  const cwDismissed = useContentWarningStore((s) =>
    s.isChannelDismissed(channelId),
  );
  const channelCW = channel?.contentWarning;
  const spaceDrop = useChatSpaceDrop(channelId);

  if (channelCW && !cwDismissed) {
    return (
      <ContentWarningInterstitial
        channelId={channelId}
        channelName={channel?.name ?? ''}
        contentWarning={channelCW}
      />
    );
  }

  return (
    <div className="flex flex-1 min-h-0 min-w-0">
      <div
        className="relative flex flex-1 flex-col min-h-0 min-w-0"
        {...spaceDrop.props}
      >
        {spaceDrop.overlay}
        {/* Floating unread indicator */}
        <div aria-live="polite">
          {unreadSnapshot && (
            <button
              type="button"
              className="absolute top-2 left-1/2 z-10 -translate-x-1/2 rounded-full bg-accent px-4 py-1.5 text-xs font-medium text-black shadow-md hover:bg-accent-hover transition-colors animate-slide-down"
              onClick={() => {
                const { anchor } = unreadSnapshot;
                setUnreadSnapshot(null);
                scrollToMessage(anchor);
              }}
              aria-label={`Jump to ${unreadSnapshot.count} new messages`}
            >
              &uarr; {unreadSnapshot.count > 99 ? '99+' : unreadSnapshot.count}{' '}
              new message{unreadSnapshot.count !== 1 ? 's' : ''}
            </button>
          )}
        </div>

        {/* Message list */}
        <div
          ref={scrollRef}
          className="flex flex-1 flex-col overflow-y-auto px-4 pt-2 pb-4"
          onScroll={handleScroll}
          onTouchStart={() => {
            // On mobile, tapping the message list dismisses keyboard and emoji panel
            const active = document.activeElement;
            if (active instanceof HTMLTextAreaElement) active.blur();
            if (mobileEmojiOpen) setMobileEmojiOpen(false);
          }}
          data-testid="message-list"
        >
          {isLoading && messages.length === 0 && (
            <div className="flex flex-1 items-center justify-center text-sm text-text-muted">
              Loading messages…
            </div>
          )}

          {!isLoading && messages.length === 0 && (
            <div className="flex flex-1 items-end justify-center pb-2 text-sm text-text-muted">
              No messages yet. Start the conversation!
            </div>
          )}

          <div className="mt-auto">
            {messages.map((msg, idx) => {
              // Skip messages absorbed into a grouped join
              if (hiddenIds.has(msg.id)) return null;

              const joinGroup = joinGroups.get(msg.id);
              const prev = messages[idx - 1];
              const afterUnreadDivider =
                !!unreadSnapshot && prev?.id === unreadSnapshot.anchor;

              return (
                <Fragment key={msg.id}>
                  {unreadSnapshot &&
                    idx > 0 &&
                    messages[idx - 1]?.id === unreadSnapshot.anchor && (
                      <div
                        ref={unreadDividerRef}
                        className="my-2 flex items-center gap-3"
                      >
                        <div className="h-px flex-1 bg-accent" />
                        <span className="text-xs font-semibold text-accent">
                          New Activity
                        </span>
                        <div className="h-px flex-1 bg-accent" />
                      </div>
                    )}
                  {joinGroup ? (
                    <GroupedJoinMessage
                      userIds={joinGroup.userIds}
                      createdAt={joinGroup.lastCreatedAt}
                      serverId={serverId}
                    />
                  ) : (
                    <MessageItem
                      msg={msg}
                      webhookGrouped={
                        !afterUnreadDivider &&
                        !hiddenIds.has(prev?.id ?? '') &&
                        continuesWebhookGroup(prev, msg, MessageType.WEBHOOK)
                      }
                      channelId={channelId}
                      currentUserId={currentUser?.id}
                      serverId={serverId}
                      needsEncryption={needsEncryption}
                      timeTick={timeTick}
                      isEditing={editingMessageId === msg.id}
                      onStartEdit={() => requestEdit(msg.id)}
                      onCancelEdit={cancelEdit}
                      onEditDirtyChange={setEditDirty}
                      onReply={() => handleReply(msg)}
                      onJumpToMessage={scrollToMessage}
                      canManageMessages={canManageMessages}
                      composerFocusRef={composerFocusRef}
                    />
                  )}
                </Fragment>
              );
            })}
          </div>
        </div>

        {/* Error banner */}
        {error && (
          <div className="flex-shrink-0 border-t border-border bg-error/10 px-4 py-2 text-xs text-error">
            {error}
          </div>
        )}

        {/* Typing indicator */}
        <div className="flex-shrink-0">
          <TypingIndicator channelId={channelId} serverId={serverId} />
        </div>

        {/* Return to Present button */}
        {viewMode === 'historical' && (
          <div className="flex justify-center py-1 flex-shrink-0">
            <button
              type="button"
              className="rounded-full bg-accent px-4 py-1.5 text-xs font-medium text-white shadow-md hover:bg-accent-hover transition-colors"
              onClick={() => {
                wasNearBottomRef.current = true;
                setUnreadSnapshot(null);
                useMessageStore.getState().returnToPresent(channelId);
                getMessages(channelId)
                  .then((res) =>
                    decryptFetchedMessages(channelId, res.messages),
                  )
                  .catch(() => {});
              }}
            >
              Return to Present
            </button>
          </div>
        )}

        {/* Message input — replaced with key status bar when keys unavailable */}
        {needsEncryption && !keysAvailable ? (
          <div className="flex flex-shrink-0 items-center gap-3 border-t border-border px-4 py-3">
            <LockKeyIcon
              size={18}
              className="flex-shrink-0 text-text-muted"
              aria-hidden="true"
            />
            <p className="text-sm text-text-muted">
              <span className="font-medium text-accent">
                {"You're almost there! "}
              </span>
              {isSessionReady()
                ? 'Waiting for encryption keys — when a member of the channel comes online, keys will be shared with you.'
                : 'Loading your encryption keys — this only takes a moment.'}
            </p>
          </div>
        ) : (
          <MessageComposer
            channelId={channelId}
            serverId={serverId}
            disabled={viewMode === 'historical'}
            encryption={channelEncryption}
            mobileEmojiOpen={mobileEmojiOpen}
            onMobileEmojiToggle={handleMobileEmojiToggle}
            onMobileEmojiClose={handleMobileEmojiClose}
            insertEmojiRef={insertEmojiRef}
            focusRef={composerFocusRef}
          />
        )}

        {/* Mobile emoji picker panel / transition spacer */}
        {isMobile && mobileEmojiOpen && (
          <MobileEmojiPanel
            serverId={serverId}
            panelHeight={keyboardHeightRef.current}
            onEmojiSelect={handleMobileEmojiSelect}
            onSearchFocusChange={handleMobileSearchFocusChange}
          />
        )}
        {isMobile && !mobileEmojiOpen && transitionHeight > 0 && (
          <div
            className="flex-shrink-0 bg-bg-elevated border-t border-border safe-bottom"
            style={{ height: transitionHeight }}
          />
        )}
      </div>

      {/* Pinned messages sidebar */}
      {showPins && (
        <PinnedMessagesPanel
          channelId={channelId}
          serverId={serverId}
          canUnpin={(authorId) =>
            messageActions({
              isOwn: authorId === currentUser?.id,
              isSystem: false,
              inServer: !!serverId,
              canManageMessages,
            }).canPin
          }
          onClose={() => onTogglePins?.()}
          onJumpToMessage={scrollToMessage}
        />
      )}

      {/* Member list sidebar */}
      {showMembers && serverId && (
        <div className="w-52 flex-shrink-0 border-l border-border overflow-y-auto">
          <MemberList serverId={serverId} />
        </div>
      )}

      {/* Discard edit confirmation dialog */}
      <Dialog.Root
        open={discardDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            setPendingEditId(null);
            setDiscardDialogOpen(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-full max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-xl bg-bg-elevated p-6 shadow-lg animate-scale-in">
            <Dialog.Title className="text-lg font-semibold text-text">
              Discard Changes
            </Dialog.Title>
            <p className="mt-2 text-sm text-text-muted">
              You have unsaved edits. Discard your changes?
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text-muted hover:bg-bg-elevated hover:text-text"
                >
                  Keep Editing
                </button>
              </Dialog.Close>
              <button
                type="button"
                className="rounded-md bg-error px-4 py-2 text-sm font-medium text-white hover:bg-error/80"
                onClick={() => {
                  editDirtyRef.current = false;
                  setEditingMessageId(pendingEditId);
                  setPendingEditId(null);
                  setDiscardDialogOpen(false);
                }}
              >
                Discard
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

/** Resolve author display name via the shared fallback chain. */
function useAuthorName(authorId: string, serverId: string | undefined) {
  return useDisplayName(authorId, serverId);
}

// --- Encrypted attachment placeholder (reserves layout space before decrypt) ---

/** Mirrors the ImageGrid + AttachmentRenderer layout with skeleton placeholders. */
function EncryptedAttachmentPlaceholder({
  attachments,
}: {
  attachments: Attachment[];
}) {
  const images = attachments.filter((a) => a.contentType.startsWith('image/'));
  const nonImages = attachments.filter(
    (a) => !a.contentType.startsWith('image/'),
  );

  return (
    <div className="mt-1 flex flex-col gap-2">
      {images.length === 1 && <SingleImagePlaceholder attachment={images[0]} />}
      {images.length > 1 && <ImageGridPlaceholder images={images} />}
      {nonImages.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {nonImages.map((att) =>
            att.contentType.startsWith('video/') ? (
              <SingleImagePlaceholder key={att.id} attachment={att} />
            ) : (
              <div
                key={att.id}
                className="flex h-12 w-60 items-center gap-2 rounded-md border border-border bg-bg-surface px-3"
              >
                <div className="h-4 w-4 rounded bg-bg-elevated" />
                <div className="h-3 flex-1 rounded bg-bg-elevated" />
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** Single image/video: constrained aspect ratio, same as ImageAttachment. */
function SingleImagePlaceholder({ attachment }: { attachment: Attachment }) {
  const hasAspectRatio = attachment.width > 0 && attachment.height > 0;
  return (
    <div
      className="rounded-md bg-bg-surface overflow-hidden"
      style={
        hasAspectRatio
          ? {
              aspectRatio: `${attachment.width}/${attachment.height}`,
              maxWidth: Math.min(400, attachment.width),
              maxHeight: 300,
            }
          : { maxWidth: 400, maxHeight: 300, aspectRatio: '4/3' }
      }
    >
      {attachment.microThumbnail.length > 0 && (
        <img
          src={microThumbDataURI(attachment.microThumbnail)}
          alt=""
          aria-hidden="true"
          className="h-full w-full object-cover blur-xl scale-110"
        />
      )}
    </div>
  );
}

/** Multi-image grid: mirrors ImageGrid layout with square cells. */
function ImageGridPlaceholder({ images }: { images: Attachment[] }) {
  const count = images.length;
  const gridClass =
    count === 2
      ? 'grid grid-cols-2 gap-1'
      : count === 3
        ? 'grid grid-cols-2 grid-rows-2 gap-1'
        : 'grid grid-cols-2 gap-1';

  return (
    <div className={`${gridClass} max-w-[400px] rounded-md overflow-hidden`}>
      {images.map((img, i) => (
        <div
          key={img.id}
          className={`relative bg-bg-surface overflow-hidden ${count === 3 && i === 0 ? 'row-span-2' : ''}`}
          style={{ aspectRatio: count === 3 && i === 0 ? '1/2' : '1/1' }}
        >
          {img.microThumbnail.length > 0 && (
            <img
              src={microThumbDataURI(img.microThumbnail)}
              alt=""
              aria-hidden="true"
              className="h-full w-full object-cover blur-xl scale-110"
            />
          )}
        </div>
      ))}
    </div>
  );
}

/** Convert raw bytes to a base64 data URI for inline display. */
function microThumbDataURI(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]);
  }
  return `data:image/webp;base64,${btoa(binary)}`;
}

// --- Scrambling "decrypting" placeholder (à la charmbracelet/mods) ---

const CIPHER =
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' +
  '!@#$%^&*+-=~<>?' +
  'ｦｧｨｩｪｫｬｭｮｯｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ';

function scramble(len: number): string[] {
  const arr: string[] = [];
  for (let i = 0; i < len; i++) {
    arr.push(CIPHER[Math.floor(Math.random() * CIPHER.length)]);
  }
  return arr;
}

/** Placeholder with cycling characters, mimicking a cipher being decoded. */
function DecryptingText() {
  // Stable per-instance "shape": random word-lengths with spaces between them.
  const [layout] = useState(() => {
    const totalLen = 10 + Math.floor(Math.random() * 18);
    const spaces = new Set<number>();
    let pos = 3 + Math.floor(Math.random() * 4);
    while (pos < totalLen - 1) {
      spaces.add(pos);
      pos += 3 + Math.floor(Math.random() * 5);
    }
    return { totalLen, spaces };
  });

  const bufRef = useRef(scramble(layout.totalLen));
  const [chars, setChars] = useState(() => bufRef.current);

  useEffect(() => {
    const { totalLen, spaces } = layout;
    const buf = bufRef.current;
    const id = setInterval(() => {
      // Change ~30% of non-space characters per tick for a ripple effect
      for (let i = 0; i < totalLen; i++) {
        if (spaces.has(i)) continue;
        if (Math.random() < 0.3) {
          buf[i] = CIPHER[Math.floor(Math.random() * CIPHER.length)];
        }
      }
      setChars([...buf]);
    }, 70);
    return () => clearInterval(id);
  }, [layout]);

  const display = chars.map((c, i) => (layout.spaces.has(i) ? '\u2004' : c));

  return (
    <output
      className="inline-block font-mono text-sm text-text-muted/50 select-none"
      aria-label="Encrypted message"
    >
      {display.join('')}
    </output>
  );
}

/** Resolve author avatar URL from auth store (self) or users store (cached profiles). */
function useAuthorAvatar(authorId: string) {
  const ownAvatar = useAuthStore((s) =>
    s.user?.id === authorId ? s.user.avatarUrl : undefined,
  );
  const cachedAvatar = useUsersStore((s) => s.profiles[authorId]?.avatarUrl);
  return ownAvatar ?? cachedAvatar;
}

const MessageItem = memo(function MessageItem({
  msg,
  channelId,
  currentUserId,
  serverId,
  needsEncryption,
  timeTick: _timeTick,
  isEditing,
  onStartEdit,
  onCancelEdit,
  onEditDirtyChange,
  onReply,
  onJumpToMessage,
  canManageMessages,
  webhookGrouped = false,
  composerFocusRef,
}: {
  msg: Message;
  channelId: string;
  currentUserId: string | undefined;
  serverId: string | undefined;
  needsEncryption: boolean;
  timeTick: number;
  isEditing: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onEditDirtyChange: (dirty: boolean) => void;
  onReply: () => void;
  onJumpToMessage: (messageId: string) => void;
  canManageMessages: boolean;
  /** A webhook message continuing the previous one's group. */
  webhookGrouped?: boolean;
  /** Where focus goes after deleting a message with no neighbor to land on. */
  composerFocusRef: RefObject<Focusable | null>;
}) {
  const isOwn = msg.authorId === currentUserId;
  const actions = messageActions({
    isOwn,
    isSystem: msg.type !== 0,
    inServer: !!serverId,
    canManageMessages,
  });
  const isPinned = usePinStore((s) => !!s.pinnedIds[msg.channelId]?.[msg.id]);
  // Resolve message text. Gateway pre-decrypts real-time messages (keyVersion→0).
  // Historical messages are decrypted in the fetch effect above.
  // keyVersion > 0 means still encrypted; 0 means plaintext.
  const isStillEncrypted = needsEncryption && msg.keyVersion > 0;
  const { text, spaceRefs } = useMemo(() => {
    // Always parse through safeParseMessageText to handle V1 JSON format.
    // This prevents raw JSON like {"t":"hello","a":{}} from leaking to the UI
    // when decryptInBackground updates the store after the first render.
    if (msg.encryptedContent.length > 0 && !isStillEncrypted) {
      return parseRenderableContent(msg.encryptedContent);
    }
    return { text: '', spaceRefs: undefined };
  }, [msg.encryptedContent, isStillEncrypted]);
  const memberName = useAuthorName(msg.authorId, serverId);
  const authorAvatar = useAuthorAvatar(msg.authorId);
  const authorLabel = memberName;
  const authorColor = useDisplayColor(msg.authorId, serverId);
  const time = msg.createdAt
    ? new Date(Number(msg.createdAt.seconds) * 1000)
    : null;

  // Reply preview: look up parent message from byId
  const parentMessage = useMessageStore((s) =>
    msg.replyToId ? (s.byId[channelId]?.[msg.replyToId] ?? null) : null,
  );
  const parentAuthorName = useAuthorName(
    parentMessage?.authorId ?? '',
    serverId,
  );

  const isMobile = useMobile();
  // The author's menu is right-click only. On touch a long-press on the name
  // is the message's: the row's menu on a tablet, quick reactions on a phone.
  const touch = useCoarsePointer();
  const [editError, setEditError] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  // The message row, and whatever opened the delete dialog: the toolbar's
  // Delete button, or the row itself when the context menu or the mobile
  // action sheet did (their items are gone by the time the dialog closes).
  const rowRef = useRef<HTMLDivElement>(null);
  const deleteOpenerRef = useRef<HTMLElement | null>(null);
  const openDeleteDialog = (opener: HTMLElement | null) => {
    deleteOpenerRef.current = opener;
    setDeleteDialogOpen(true);
  };
  const [reactionsDialogOpen, setReactionsDialogOpen] = useState(false);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const [quickReactionAnchor, setQuickReactionAnchor] =
    useState<DOMRect | null>(null);
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [mobileEmojiPickerOpen, setMobileEmojiPickerOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const editEditorRef = useRef<ComposerEditorHandle>(null);

  const longPressHandlers = useLongPress(
    useCallback((rect: DOMRect) => setQuickReactionAnchor(rect), []),
  );

  // Clear edit error when isEditing transitions to true.
  const prevIsEditingRef = useRef(false);
  useLayoutEffect(() => {
    if (isEditing && !prevIsEditingRef.current) {
      setEditError('');
    }
    prevIsEditingRef.current = isEditing;
  });

  // Report dirty state to ChannelView so it can decide whether to show
  // the discard dialog on Escape or when switching to another message.
  useEffect(() => {
    onEditDirtyChange(isEditing && (editEditorRef.current?.isDirty() ?? false));
  }, [isEditing, onEditDirtyChange]);

  const handleReactionSelect = useCallback(
    (emoji: string) => {
      setReactionPickerOpen(false);
      toggleReaction(msg.channelId, msg.id, emoji, false);
    },
    [msg.channelId, msg.id],
  );

  function cancelEdit() {
    setEditError('');
    onCancelEdit();
  }

  const kind: MessageMenuProps['kind'] =
    msg.type === MessageType.WEBHOOK
      ? 'webhook'
      : msg.type > 0
        ? 'system'
        : 'user';
  const menuProps: MessageMenuProps = {
    messageId: msg.id,
    channelId: msg.channelId,
    kind,
    isOwn,
    inServer: !!serverId,
    canManageMessages,
    text:
      kind === 'webhook'
        ? (parseWebhookContent(msg.encryptedContent)?.content ?? '')
        : kind === 'user'
          ? text
          : '',
    onReply,
    onEdit: onStartEdit,
    onDelete: () => openDeleteDialog(rowRef.current),
    onReport: () => setReportModalOpen(true),
    onViewProfile: () => openProfilePane(msg.authorId),
    onViewReactions: () => setReactionsDialogOpen(true),
    onReact: handleReactionSelect,
  };

  const authorMenu = useMemo(
    () => ({ userId: msg.authorId, serverId }),
    [msg.authorId, serverId],
  );

  const messageBody = (
    <div
      ref={rowRef}
      // Focusable from script only: where focus returns from this message's
      // menu and dialogs, so a keyboard user stays on the message.
      tabIndex={-1}
      className="group relative rounded-md px-2 py-1 outline-none hover:bg-bg-surface/50 focus-visible:bg-bg-surface/50 focus-visible:ring-1 focus-visible:ring-border transition-colors"
      data-message-id={msg.id}
      {...(isMobile ? longPressHandlers : {})}
    >
      {/* Reply preview bar (shown above message content when this is a reply) */}
      {msg.replyToId && (
        <ReplyPreviewBar
          parentMessage={parentMessage}
          parentAuthorName={parentAuthorName}
          parentAuthorId={parentMessage?.authorId}
          serverId={serverId}
          onJump={() => {
            if (msg.replyToId) onJumpToMessage(msg.replyToId);
          }}
        />
      )}

      {/* Hover action buttons (desktop only) */}
      {!isMobile && (
        <div
          className={`absolute -top-2 right-4 flex items-center gap-0.5 rounded-md border border-border bg-bg-elevated px-1 py-0.5 shadow-sm transition-opacity ${reactionPickerOpen || moreMenuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'}`}
          style={{ shapeRendering: 'geometricPrecision' }}
        >
          <button
            type="button"
            className="p-1 text-text-muted hover:text-text rounded"
            onClick={onReply}
            title="Reply"
          >
            <ArrowBendUpLeftIcon size={20} weight="fill" aria-hidden="true" />
          </button>
          <Popover.Root
            open={reactionPickerOpen}
            onOpenChange={setReactionPickerOpen}
          >
            <Popover.Trigger asChild>
              <button
                type="button"
                className="p-1 text-text-muted hover:text-text rounded"
                title="Add reaction"
              >
                <SmileyIcon size={20} weight="fill" aria-hidden="true" />
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                className="z-50 rounded-xl border border-border shadow-lg data-[state=open]:animate-scale-in data-[state=closed]:animate-scale-out"
                side="top"
                align="end"
                sideOffset={8}
                collisionPadding={16}
              >
                <EmojiPicker
                  onEmojiSelect={handleReactionSelect}
                  serverId={serverId}
                />
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          {isOwn ? (
            <>
              <button
                type="button"
                className="p-1 text-text-muted hover:text-text rounded"
                onClick={onStartEdit}
                title="Edit"
              >
                <PencilSimpleIcon size={20} weight="fill" aria-hidden="true" />
              </button>
              <button
                type="button"
                className="p-1 text-text-muted hover:text-error rounded"
                onClick={(e) => openDeleteDialog(e.currentTarget)}
                title="Delete"
              >
                <TrashIcon size={20} weight="fill" aria-hidden="true" />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="p-1 text-text-muted hover:text-text rounded"
                onClick={() => {
                  navigator.clipboard.writeText(text);
                }}
                title="Copy"
              >
                <CopyIcon size={20} weight="fill" aria-hidden="true" />
              </button>
              {actions.canDelete && (
                <button
                  type="button"
                  className="p-1 text-text-muted hover:text-error rounded"
                  onClick={(e) => openDeleteDialog(e.currentTarget)}
                  title="Delete"
                >
                  <TrashIcon size={20} weight="fill" aria-hidden="true" />
                </button>
              )}
            </>
          )}
          <MoreMenu
            body={MessageMenu}
            props={menuProps}
            label="More actions"
            className="p-1 text-text-muted hover:text-text rounded"
            icon={<DotsThreeIcon size={20} weight="bold" aria-hidden="true" />}
            onOpenChange={setMoreMenuOpen}
          />
        </div>
      )}

      <div className="flex items-start gap-2">
        <ObjectMenu body={UserMenu} props={authorMenu} disabled={touch}>
          <span className="contents">
            <ProfilePopoverCard userId={msg.authorId} serverId={serverId}>
              <button
                type="button"
                className="mt-0.5 flex-shrink-0 cursor-pointer"
              >
                <Avatar
                  avatarUrl={authorAvatar}
                  displayName={authorLabel}
                  size="md"
                />
              </button>
            </ProfilePopoverCard>
          </span>
        </ObjectMenu>
        <div className="min-w-0 flex-1 select-text">
          <div className="flex items-baseline gap-2">
            <ObjectMenu body={UserMenu} props={authorMenu} disabled={touch}>
              <span className="contents">
                <ProfilePopoverCard userId={msg.authorId} serverId={serverId}>
                  <button
                    type="button"
                    className="text-sm font-medium cursor-pointer hover:underline text-text"
                    style={authorColor ? { color: authorColor } : undefined}
                  >
                    {authorLabel}
                  </button>
                </ProfilePopoverCard>
              </span>
            </ObjectMenu>
            {time && (
              <span className="text-xs text-text-subtle" title={toISO(time)}>
                {formatRelativeTime(time)}
              </span>
            )}
            {isPinned && (
              <PushPinIcon
                size={12}
                className="text-text-muted inline"
                aria-label="Pinned"
              />
            )}
            {msg.editedAt && (
              <span className="text-xs text-text-subtle">(edited)</span>
            )}
          </div>

          {isEditing ? (
            <div className="mt-1">
              <div
                className="w-full overflow-y-auto rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text focus-within:border-accent"
                style={{ maxHeight: isMobile ? '80px' : '150px' }}
              >
                <Suspense fallback={<div className="h-6 animate-pulse" />}>
                  <ProsemirrorAdapterProvider>
                    <ComposerEditor
                      ref={editEditorRef}
                      initialText={text}
                      placeholder="Edit message"
                      onSend={async (wireText) => {
                        const trimmed = wireText.trim();
                        if (!trimmed || trimmed === text) {
                          cancelEdit();
                          return;
                        }
                        setIsSaving(true);
                        setEditError('');
                        try {
                          const plaintext = buildMessageContent(trimmed);
                          let content: Uint8Array;
                          let kv: number | undefined;
                          if (needsEncryption) {
                            try {
                              const encrypted = await encryptMessage(
                                channelId,
                                plaintext,
                              );
                              content = encrypted.data;
                              kv = encrypted.keyVersion;
                            } catch {
                              setEditError('Encryption failed');
                              setIsSaving(false);
                              return;
                            }
                          } else {
                            content = plaintext;
                          }
                          await editMessage({
                            channelId: msg.channelId,
                            messageId: msg.id,
                            encryptedContent: content,
                            keyVersion: kv,
                          });
                          onCancelEdit();
                        } catch {
                          setEditError('Failed to save edit');
                        } finally {
                          setIsSaving(false);
                        }
                      }}
                      onCancel={cancelEdit}
                      channelId={channelId}
                      autoFocus
                    />
                  </ProsemirrorAdapterProvider>
                </Suspense>
              </div>
              {editError && (
                <p className="text-xs text-error mt-1">{editError}</p>
              )}
              <div className="flex items-center gap-2 mt-1">
                <button
                  type="button"
                  onClick={cancelEdit}
                  disabled={isSaving}
                  className="text-xs text-text-muted hover:text-text"
                >
                  Cancel
                </button>
                <span className="text-xs text-text-subtle">
                  escape to cancel &middot; enter to save
                </span>
              </div>
            </div>
          ) : isStillEncrypted ? (
            <>
              <DecryptingText />
              {msg.attachments.length > 0 && (
                <EncryptedAttachmentPlaceholder attachments={msg.attachments} />
              )}
            </>
          ) : (
            <>
              {text && <MarkdownRenderer content={text} serverId={serverId} />}
              {msg.embeds.length > 0 && (
                <div className="flex flex-col gap-1">
                  {msg.embeds.map((embed, i) => (
                    <LinkPreviewCard key={embed.url || i} embed={embed} />
                  ))}
                </div>
              )}
              {msg.attachments.length > 0 && (
                <AttachmentRenderer
                  attachments={msg.attachments}
                  channelId={channelId}
                />
              )}
              {spaceRefs && (
                <SpaceRefCards channelId={channelId} refs={spaceRefs} />
              )}
            </>
          )}

          <ReactionBar
            channelId={msg.channelId}
            messageId={msg.id}
            serverId={serverId}
          />
        </div>
        {/* end content column */}
      </div>
      {/* end avatar + content row */}
    </div>
  );

  // Webhook and system messages keep their own layouts, wrapped in a row
  // that carries the same menu and dialogs as a user's message.
  const row =
    kind === 'user' ? (
      isMobile ? (
        messageBody
      ) : (
        <ObjectMenu body={MessageMenu} props={menuProps}>
          {messageBody}
        </ObjectMenu>
      )
    ) : (
      <ObjectMenu body={MessageMenu} props={menuProps}>
        <div
          ref={rowRef}
          tabIndex={-1}
          className="rounded-md outline-none focus-visible:ring-1 focus-visible:ring-border"
          data-message-id={msg.id}
        >
          {kind === 'webhook' ? (
            <WebhookMessage
              encryptedContent={msg.encryptedContent}
              createdAt={msg.createdAt}
              serverId={serverId}
              grouped={webhookGrouped}
            />
          ) : (
            <SystemMessage
              type={msg.type}
              encryptedContent={msg.encryptedContent}
              createdAt={msg.createdAt}
              serverId={serverId}
            />
          )}
        </div>
      </ObjectMenu>
    );

  return (
    <>
      {row}

      {/* Mobile quick reaction bar */}
      {quickReactionAnchor && (
        <QuickReactionBar
          messageId={msg.id}
          channelId={msg.channelId}
          encryptedContent={msg.encryptedContent}
          anchorRect={quickReactionAnchor}
          onClose={() => setQuickReactionAnchor(null)}
          onOpenContextMenu={() => setMobileActionsOpen(true)}
          onOpenFullPicker={() => setMobileEmojiPickerOpen(true)}
        />
      )}

      {/* Mobile message actions bottom sheet; mounted only while open, so a
          long message list doesn't hold a closed dialog per row */}
      {mobileActionsOpen && (
        <MenuSheet open onOpenChange={setMobileActionsOpen}>
          <MessageMenu {...menuProps} />
        </MenuSheet>
      )}

      {/* Mobile full emoji picker (bottom sheet style) */}
      {mobileEmojiPickerOpen && (
        <>
          <div
            data-swipe-back-ignore
            className="fixed inset-0 z-[60] bg-black/30"
            onTouchStart={(e) => {
              e.stopPropagation();
              setMobileEmojiPickerOpen(false);
            }}
          />
          <div
            data-swipe-back-ignore
            className="fixed bottom-0 left-0 right-0 z-[61] rounded-t-2xl bg-bg-elevated border-t border-border safe-bottom animate-slide-up"
            style={{ maxHeight: '70dvh' }}
          >
            <div className="mx-auto mt-2 mb-1 h-1 w-8 rounded-full bg-border" />
            <EmojiPicker
              onEmojiSelect={(emoji) => {
                handleReactionSelect(emoji);
                setMobileEmojiPickerOpen(false);
              }}
              serverId={serverId}
            />
          </div>
        </>
      )}

      <DeleteMessageDialog
        channelId={msg.channelId}
        messageId={msg.id}
        hasAttachments={msg.attachments.length > 0}
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        returnFocusTo={() => [deleteOpenerRef.current, rowRef.current]}
        focusAfterDelete={() =>
          neighborMessageRow(rowRef.current) ?? composerFocusRef.current
        }
      />

      <ReactionsDialog
        messageId={msg.id}
        serverId={serverId}
        open={reactionsDialogOpen}
        onOpenChange={setReactionsDialogOpen}
      />

      <ReportModal
        open={reportModalOpen}
        onClose={() => setReportModalOpen(false)}
        target={{
          kind: 'message',
          messageId: msg.id,
          targetUserId: msg.authorId,
        }}
      />
    </>
  );
});

/** Compact reply preview bar shown above a message that is a reply. */
function ReplyPreviewBar({
  parentMessage,
  parentAuthorName,
  parentAuthorId,
  serverId,
  onJump,
}: {
  parentMessage: Message | null;
  parentAuthorName: string;
  parentAuthorId: string | undefined;
  serverId: string | undefined;
  onJump: () => void;
}) {
  const parentColor = useDisplayColor(parentAuthorId ?? '', serverId);
  const parentText = useMemo(
    () =>
      parentMessage ? safeParseMessageText(parentMessage.encryptedContent) : '',
    [parentMessage],
  );

  if (!parentMessage) {
    return (
      <div className="mb-0.5 text-xs text-text-subtle italic">
        Original message not available
      </div>
    );
  }

  const parentLabel = parentAuthorName;
  const snippet = stripMarkdown(parentText).slice(0, 80);

  return (
    <button
      type="button"
      className="mb-0.5 flex items-center gap-1.5 text-xs text-text-muted hover:text-text cursor-pointer border-l-2 border-text-subtle pl-2 w-full text-left"
      onClick={onJump}
    >
      <span
        className="font-medium text-text-muted"
        style={parentColor ? { color: parentColor } : undefined}
      >
        {parentLabel}
      </span>
      <span className={`truncate text-text-subtle${snippet ? '' : ' italic'}`}>
        {snippet ||
          (parentMessage.attachments.length > 0
            ? 'Click to see attachment'
            : 'Original message was deleted')}
      </span>
    </button>
  );
}
