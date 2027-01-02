import type { EncryptedUploadResult, UploadedFile } from '@meza/core';
import {
  buildMessageContent,
  deliverText,
  gatewaySendTyping,
  MAX_SPACE_REFS,
  needsPortableImage,
  Permissions,
  queueText,
  type SpaceEntry,
  sendMessage,
  toPortableImage,
  uploadEncryptedFile,
  useAuthStore,
  useChannelStore,
  useMessageStore,
  useToastStore,
} from '@meza/core';
import {
  ImagesIcon,
  PaperclipIcon,
  PaperPlaneRightIcon,
} from '@phosphor-icons/react';
import { ProsemirrorAdapterProvider } from '@prosemirror-adapter/react';
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { getCommand } from '../../commands/index.ts';
import { useChannelEncryption } from '../../hooks/useChannelEncryption.ts';
import { useChannelPermission } from '../../hooks/useChannelPermission.ts';
import { useDisplayName } from '../../hooks/useDisplayName.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { usePlainText } from '../../hooks/usePlainText.ts';
import { useComposerDropStore } from '../../stores/composerDrops.ts';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  planAttachments,
  skippedNotices,
} from '../../utils/fileDrop.ts';
import { extractMentions, splitTokens } from '../../utils/mezaTokens.ts';
import { openFileDialog } from '../../utils/uiTiming.ts';
import {
  BAR_BUTTON,
  BAR_ICON_SIZE,
  COMPOSER_TEXT_PAD,
} from '../shared/barButton.ts';
import { ChannelAutocomplete } from './ChannelAutocomplete.tsx';
import {
  AttachmentTray,
  type PendingFile,
} from './composer/AttachmentTray.tsx';
import type { AutocompleteState } from './composer/ComposerEditor.tsx';
import { ComposerEditor } from './composer/LazyComposerEditor.tsx';
import type { ComposerEditorHandle } from './composer/schema.ts';
import {
  describeUploadError,
  eachLimit,
  GENERIC_UPLOAD_ERROR,
} from './composerFiles.ts';
import { EmojiAutocomplete } from './EmojiAutocomplete.tsx';
import { EmojiPickerButton } from './EmojiPickerButton.tsx';
import { GifPicker } from './GifPicker.tsx';
import { MentionAutocomplete } from './MentionAutocomplete.tsx';
import type { Focusable } from './messageFocus.ts';
import { messagePreviewMarkdown } from './messagePreview.ts';
import { SlashCommandAutocomplete } from './SlashCommandAutocomplete.tsx';
import { SendQueue } from './sendQueue.ts';
import { StagedStash, stagedIn } from './stagedAttachments.ts';

/** Inserts a picked emoji; a custom one (`<:name:id>`) gets a space after. */
function insertEmoji(editor: ComposerEditorHandle, emoji: string) {
  const isCustom = typeof splitTokens(emoji)[0] === 'object';
  editor.insertText(isCustom ? `${emoji} ` : emoji);
}

/** Uploads in flight at once for one message. */
const UPLOAD_CONCURRENCY = 3;

const SEND_BUSY = 'Wait for your message to finish sending.';

/** A Space file staged as a share card, tagged like a PendingFile. */
interface PendingRef {
  channelId: string;
  entry: SpaceEntry;
}

/** A staged file set aside while its channel isn't shown: no preview URL. */
type StashedFile = Pick<PendingFile, 'id' | 'file' | 'isSpoiler' | 'channelId'>;

/**
 * Per channel, what a composer had staged when it moved to another channel
 * or unmounted, restored when that channel's composer shows again (as the
 * editor does with draft text).
 */
const stash = new StagedStash<StashedFile, SpaceEntry>();

function previewOf(file: File): string | null {
  return file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
}

interface MessageComposerProps {
  channelId: string;
  serverId?: string;
  disabled?: boolean;
  /** Channel encryption state — passed from ChannelView to avoid a duplicate hook. */
  encryption?: import('../../hooks/useChannelEncryption.ts').ChannelEncryption;
  /** Mobile-only: whether the emoji panel is open below the composer. */
  mobileEmojiOpen?: boolean;
  /** Mobile-only: toggle the emoji panel. */
  onMobileEmojiToggle?: () => void;
  /** Mobile-only: close emoji panel while keeping a spacer for keyboard transition. */
  onMobileEmojiClose?: () => void;
  /** Ref that ChannelView uses to call insertEmoji from the mobile panel. */
  insertEmojiRef?: React.MutableRefObject<((text: string) => void) | null>;
  /** Set while the composer is mounted: focuses its editor. */
  focusRef?: React.MutableRefObject<Focusable | null>;
  /** Set while the composer is mounted: stages files dropped on its chat. */
  addFilesRef?: React.MutableRefObject<((files: File[]) => void) | null>;
  /** Set while files dragged over this chat would be taken: where they go. */
  fileDropLabel?: string | null;
}

export function MessageComposer({
  channelId,
  serverId,
  disabled,
  encryption: encryptionProp,
  mobileEmojiOpen,
  onMobileEmojiToggle,
  onMobileEmojiClose,
  insertEmojiRef,
  focusRef,
  addFilesRef,
  fileDropLabel,
}: MessageComposerProps) {
  // A message with attachments is being sent: its tray can't change, and no
  // other attachments can be staged. Text never blocks the composer.
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  // Everything staged, tagged by channel; only this channel's show or send.
  const [stagedFiles, setPendingFiles] = useState<PendingFile[]>([]);
  /** Space files of this channel, sent as a share card with the message */
  const [stagedRefs, setPendingRefs] = useState<PendingRef[]>([]);
  const pendingFiles = useMemo(
    () => stagedIn(stagedFiles, channelId),
    [stagedFiles, channelId],
  );
  const pendingRefs = useMemo(
    () => stagedIn(stagedRefs, channelId).map((r) => r.entry),
    [stagedRefs, channelId],
  );
  const [gifPickerQuery, setGifPickerQuery] = useState<string | null>(null);
  const [autocomplete, setAutocomplete] = useState<AutocompleteState>({
    trigger: null,
    query: '',
    range: null,
  });
  const [acSelectedIndex, setAcSelectedIndex] = useState(0);
  const sendQueueRef = useRef(new SendQueue());
  /** Cancels the send in flight: its uploads, and the send itself. */
  const sendAbortRef = useRef<AbortController | null>(null);
  /**
   * Files removed during the send in flight. Not "missing from the tray":
   * leaving the channel mid-send sets its files aside, yet they still send.
   */
  const removedMidSendRef = useRef(new Set<string>());
  /** Per file, cancels its upload when it's removed mid-send. */
  const uploadAbortsRef = useRef(new Map<string, AbortController>());
  const editorRef = useRef<ComposerEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Ref to hold the "select current item" function — set by each autocomplete component's parent logic
  const acSelectCurrentRef = useRef<(() => void) | null>(null);

  const resolvedServerId = useChannelStore(
    (s) => serverId || s.channelToServer[channelId],
  );
  const channel = useChannelStore((s) =>
    resolvedServerId
      ? s.byServer[resolvedServerId]?.find((c) => c.id === channelId)
      : undefined,
  );
  const channelName = channel?.name;
  const currentUserId = useAuthStore((s) => s.user?.id);
  // The server checks ATTACH_FILES in server channels only, not in DMs.
  const mayAttach = useChannelPermission(
    resolvedServerId,
    channelId,
    currentUserId,
    Permissions.ATTACH_FILES,
    true,
  );
  const isMobile = useMobile();
  const ownEncryption = useChannelEncryption(encryptionProp ? '' : channelId);
  const {
    encrypt,
    ready: encryptionReady,
    isEncrypted,
    retry: retryEncryption,
    unavailableReason,
  } = encryptionProp ?? ownEncryption;

  const replyingTo = useMessageStore((s) => s.replyingTo[channelId] ?? null);
  const replyAuthorName = useDisplayName(replyingTo?.authorId ?? '', serverId);

  // Expose insertEmoji to ChannelView for the mobile emoji panel
  useEffect(() => {
    if (insertEmojiRef) {
      insertEmojiRef.current = (text: string) => {
        // Don't focus editor — prevents iOS keyboard from popping up over emoji panel
        editorRef.current?.insertText(text, { focus: false });
      };
    }
    return () => {
      if (insertEmojiRef) insertEmojiRef.current = null;
    };
  }, [insertEmojiRef]);

  // Let ChannelView hand focus here when a message it was on goes away
  useEffect(() => {
    if (!focusRef) return;
    focusRef.current = {
      isConnected: true,
      focus: () => editorRef.current?.focus(),
    };
    return () => {
      focusRef.current = null;
    };
  }, [focusRef]);

  const pendingFilesRef = useRef(stagedFiles);
  pendingFilesRef.current = stagedFiles;
  /** The channel whose files this composer shows; null once it unmounts. */
  const shownChannelRef = useRef<string | null>(channelId);
  /** Files being converted (HEIC, TIFF) or fetched before they're staged. */
  const preparingRef = useRef(new Set<Promise<void>>());
  const pendingRefsRef = useRef(stagedRefs);
  pendingRefsRef.current = stagedRefs;

  // Staged attachments stay with their channel. Showing a channel restores
  // what was set aside for it; leaving it (another channel in this pane,
  // or unmounting) sets its files and refs aside and frees their previews.
  // The refs are written directly too, so StrictMode's immediate cleanup
  // sees a restore that hasn't rendered yet.
  useEffect(() => {
    shownChannelRef.current = channelId;
    const back = stash.take(channelId);
    if (back.files.length > 0) {
      const files: PendingFile[] = back.files.map((f) => ({
        ...f,
        preview: previewOf(f.file),
        status: 'ready',
        progress: 0,
        error: null,
      }));
      pendingFilesRef.current = [...pendingFilesRef.current, ...files];
      setPendingFiles((prev) => [...prev, ...files]);
    }
    if (back.refs.length > 0) {
      const refs = back.refs.map((entry) => ({ channelId, entry }));
      pendingRefsRef.current = [...pendingRefsRef.current, ...refs];
      setPendingRefs((prev) => [...prev, ...refs]);
    }
    return () => {
      shownChannelRef.current = null;
      const files = stagedIn(pendingFilesRef.current, channelId);
      const refs = stagedIn(pendingRefsRef.current, channelId);
      for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
      stash.put(channelId, {
        files: files.map(({ id, file, isSpoiler }) => ({
          id,
          file,
          isSpoiler,
          channelId,
        })),
        refs: refs.map((r) => r.entry),
      });
      pendingFilesRef.current = pendingFilesRef.current.filter(
        (f) => f.channelId !== channelId,
      );
      pendingRefsRef.current = pendingRefsRef.current.filter(
        (r) => r.channelId !== channelId,
      );
      setPendingFiles((prev) => prev.filter((f) => f.channelId !== channelId));
      setPendingRefs((prev) => prev.filter((r) => r.channelId !== channelId));
    };
  }, [channelId]);

  /** Why files can't be staged right now, or null when they can. */
  function refusal(): string | null {
    if (!mayAttach) return 'You can’t attach files here.';
    if (sendingRef.current) return SEND_BUSY;
    if (disabled) return 'Return to the present to attach files.';
    if (encryptionPending)
      return 'Waiting for encryption keys. Try again in a moment.';
    return null;
  }

  /**
   * Stage files as they are. Files over the limits are left out with a
   * toast saying which and why.
   */
  function stageFiles(list: File[]) {
    if (list.length === 0) return;
    const toast = useToastStore.getState().addToast;
    const refused = refusal();
    if (refused) {
      toast(refused, 'error');
      return;
    }
    // The ref, not the render's state, so two adds in a row both count.
    const plan = planAttachments(
      list,
      stagedIn(pendingFilesRef.current, channelId).length,
    );
    const toAdd: PendingFile[] = plan.accepted.map((file) => ({
      id: crypto.randomUUID(),
      file,
      preview: previewOf(file),
      status: 'ready',
      progress: 0,
      error: null,
      isSpoiler: false,
      channelId,
    }));
    if (toAdd.length > 0) {
      pendingFilesRef.current = [...pendingFilesRef.current, ...toAdd];
      setPendingFiles((prev) => [...prev, ...toAdd]);
    }
    for (const notice of skippedNotices(plan)) toast(notice, 'warning');
  }
  const stageFilesLatest = useRef(stageFiles);
  stageFilesLatest.current = stageFiles;

  /**
   * Stage files from the paperclip, a paste or a drop on the chat. HEIC and
   * TIFF images become JPEG or PNG first, where this browser can decode
   * them, so everyone can see them. A paste may hand over a function that
   * fetches what to attach (the original of a GIF copied in Chromium, see
   * ComposerEditor), called only once the files would be taken.
   */
  function addFiles(input: FileList | File[] | (() => Promise<File[]>)) {
    if (typeof input !== 'function') {
      // Copied now: the paperclip's FileList empties when its input resets.
      const list = Array.from(input);
      if (!list.some(needsPortableImage)) {
        stageFiles(list);
        return;
      }
      input = async () => list;
    }
    // Before any wait, and before a paste's GIF fetch goes out at all.
    const refused = refusal();
    if (refused) {
      useToastStore.getState().addToast(refused, 'error');
      return;
    }
    const forChannel = channelId;
    const files = input;
    const job = (async () => {
      // One at a time: each holds a full-size image and canvas, and a few
      // iPhone photos at once would exhaust a phone's canvas memory.
      const ready: File[] = [];
      for (const f of await files())
        ready.push(await toPortableImage(f, MAX_ATTACHMENT_BYTES));
      // Still on that channel: stage here. Otherwise its composer takes
      // them as drafts when it next shows.
      if (shownChannelRef.current === forChannel)
        stageFilesLatest.current(ready);
      else if (ready.length > 0)
        useComposerDropStore.getState().addFiles(forChannel, ready);
    })().finally(() => preparingRef.current.delete(job));
    preparingRef.current.add(job);
  }

  // Files dropped on this pane's chat come straight here, not through the
  // per-channel drop store, so a channel open in two panes still gets them
  // in the pane they were dropped on.
  const addFilesLatest = useRef(addFiles);
  addFilesLatest.current = addFiles;
  useEffect(() => {
    if (!addFilesRef) return;
    addFilesRef.current = (files) => addFilesLatest.current(files);
    return () => {
      addFilesRef.current = null;
    };
  }, [addFilesRef]);

  // Drafts handed over from elsewhere (a Space file dropped on this chat).
  const droppedFiles = useComposerDropStore((s) => s.files[channelId]);
  const droppedRefs = useComposerDropStore((s) => s.refs[channelId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: addFiles is recreated each render; run only when drafts arrive
  useEffect(() => {
    if (!droppedFiles?.length && !droppedRefs?.length) return;
    // Files dropped mid-send wait for it, so they join the next message
    // rather than being cleared with this one.
    if (sending) return;
    const { files, refs } = useComposerDropStore.getState().take(channelId);
    if (files.length > 0) addFiles(files);
    if (refs.length > 0) {
      setPendingRefs((prev) => {
        const here = stagedIn(prev, channelId);
        const added = refs
          .filter((r) => !here.some((p) => p.entry.id === r.id))
          .slice(0, Math.max(0, MAX_SPACE_REFS - here.length))
          .map((entry) => ({ channelId, entry }));
        return [...prev, ...added];
      });
    }
    editorRef.current?.focus();
  }, [droppedFiles, droppedRefs, channelId, sending]);

  function removeFile(id: string) {
    // Removing one mid-send cancels its upload; the rest go on.
    uploadAbortsRef.current.get(id)?.abort();
    removedMidSendRef.current.add(id);
    pendingFilesRef.current = pendingFilesRef.current.filter(
      (f) => f.id !== id,
    );
    setPendingFiles((prev) => {
      const removed = prev.find((f) => f.id === id);
      if (removed?.preview) URL.revokeObjectURL(removed.preview);
      return prev.filter((f) => f.id !== id);
    });
  }

  function toggleSpoiler(id: string) {
    setPendingFiles((prev) =>
      // The flag is encrypted with the upload, so a changed one goes up again.
      prev.map((f) =>
        f.id === id
          ? {
              ...f,
              isSpoiler: !f.isSpoiler,
              status: 'ready',
              result: undefined,
            }
          : f,
      ),
    );
  }

  /** Update one staged file, skipping the re-render when nothing changed. */
  const patchFile = useCallback((id: string, patch: Partial<PendingFile>) => {
    setPendingFiles((prev) => {
      const current = prev.find((f) => f.id === id);
      const unchanged =
        !current ||
        (Object.keys(patch) as (keyof PendingFile)[]).every(
          (k) => current[k] === patch[k],
        );
      return unchanged
        ? prev
        : prev.map((f) => (f === current ? { ...f, ...patch } : f));
    });
  }, []);

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    if (e.target.files && e.target.files.length > 0) {
      addFiles(e.target.files);
    }
    e.target.value = '';
  }

  function cancelReply() {
    useMessageStore.getState().setReplyingTo(channelId, null);
  }

  // The editor clears once this resolves: at once for text, which the outbox
  // then holds. With attachments it waits for them, and rejects if they or
  // the message fail, so the editor keeps the caption for another try.
  const handleSend = useCallback(
    async (overrideText?: string) => {
      let text = overrideText ?? '';

      // If no override was provided at all, nothing to do
      if (overrideText === undefined) {
        return;
      }
      // Files still being converted join this message, not the next; so do
      // any added meanwhile, which would be refused once it is sending.
      while (preparingRef.current.size > 0)
        await Promise.all(preparingRef.current);

      // Intercept slash commands
      if (text.startsWith('/')) {
        const match = text.match(/^\/(\S+)\s*(.*)/);
        if (match) {
          const [, commandName, args] = match;
          const command = getCommand(commandName);
          if (command) {
            if (commandName === 'gif') {
              setGifPickerQuery(args || '');
              editorRef.current?.clear();

              return;
            }
            if (command.silent) {
              command.execute(args, {
                channelId,
                serverId,
                sendMessage: () => {},
              });
              editorRef.current?.clear();

              return;
            }
            let transformed: string | null = null;
            command.execute(args, {
              channelId,
              serverId,
              sendMessage: (msg) => {
                transformed = msg;
              },
            });
            if (transformed !== null) {
              text = transformed;
            } else {
              editorRef.current?.clear();

              return;
            }
          }
        }
      }

      text = text.trim();
      // The ref, not the render's state: a file removed a moment ago is gone.
      const files = stagedIn(pendingFilesRef.current, channelId);
      const hasFiles = files.length > 0;
      const hasRefs = pendingRefs.length > 0;
      if (!text && !hasFiles && !hasRefs) return;
      const queue = sendQueueRef.current;
      const store = useMessageStore.getState();
      const replyTo = store.replyingTo[channelId] ?? null;
      if (!hasFiles && !hasRefs) {
        // The composer clears straight away, text and reply: the outbox has
        // them now, and shows the message if it fails.
        const id = queueText({
          channelId,
          text,
          mentions: extractMentions(text),
          replyTo,
        });
        if (replyTo) store.setReplyingTo(channelId, null);
        editorRef.current?.focus();
        queue.turn().then((finished) => deliverText(id).finally(finished));
        return;
      }
      // What is staged may be what the send under way carries.
      if (sendingRef.current) {
        useToastStore.getState().addToast(SEND_BUSY, 'error');
        throw new Error('Another message is still sending');
      }
      sendingRef.current = true;
      setSending(true);
      const batch = new AbortController();
      sendAbortRef.current = batch;
      const removed = new Set<string>();
      removedMidSendRef.current = removed;
      const finished = await queue.turn();

      try {
        // Encrypt and upload the attachments not already up from an
        // earlier try, a few at a time.
        const results = new Map<string, EncryptedUploadResult>();
        for (const f of files) if (f.result) results.set(f.id, f.result);
        const todo = files.filter((f) => !f.result);
        const failed: { name: string; error: string }[] = [];
        const todoIds = new Set(todo.map((f) => f.id));
        setPendingFiles((prev) =>
          prev.map((f) =>
            todoIds.has(f.id)
              ? { ...f, status: 'queued', progress: 0, error: null }
              : f,
          ),
        );

        await eachLimit(todo, UPLOAD_CONCURRENCY, async (pf) => {
          // Skip one removed while it waited its turn.
          if (batch.signal.aborted || removed.has(pf.id)) return;
          const ctrl = new AbortController();
          const cancel = () => ctrl.abort();
          batch.signal.addEventListener('abort', cancel, { once: true });
          uploadAbortsRef.current.set(pf.id, ctrl);
          patchFile(pf.id, { status: 'uploading' });
          try {
            const result = await uploadEncryptedFile(
              pf.file,
              channelId,
              (progress) => patchFile(pf.id, { progress }),
              pf.isSpoiler,
              ctrl.signal,
            );
            results.set(pf.id, result);
            patchFile(pf.id, { status: 'done', progress: 100, result });
          } catch (err) {
            // Aborted: removed, or the whole send was cancelled.
            if (ctrl.signal.aborted) return;
            const error = describeUploadError(err);
            failed.push({ name: pf.file.name, error });
            patchFile(pf.id, { status: 'failed', progress: 0, error });
          } finally {
            batch.signal.removeEventListener('abort', cancel);
            uploadAbortsRef.current.delete(pf.id);
          }
        });
        // Past the uploads, Escape no longer cancels the send: the message
        // goes as soon as it's encrypted, and Escape cancels a reply again.
        sendAbortRef.current = null;

        if (batch.signal.aborted || failed.length > 0) {
          setPendingFiles((prev) =>
            prev.map((f) =>
              f.status === 'queued' || f.status === 'uploading'
                ? { ...f, status: 'ready', progress: 0 }
                : f,
            ),
          );
          if (failed.length > 0) {
            const [first] = failed;
            const reason =
              first.error === GENERIC_UPLOAD_ERROR ? '' : `: ${first.error}`;
            useToastStore
              .getState()
              .addToast(
                `${failed.length === 1 ? first.name : `${failed.length} files`} didn’t upload${reason}. Nothing was sent yet; press Retry.`,
                'error',
              );
          }
          throw new Error('Send cancelled');
        }

        // Send what is still attached, in tray order; anything removed
        // meanwhile is left out, anything added meanwhile stays a draft.
        const sent = files.filter(
          (f) => results.has(f.id) && !removed.has(f.id),
        );
        const encryptedResults = sent.map(
          (f) => results.get(f.id) as EncryptedUploadResult,
        );
        if (!text && encryptedResults.length === 0 && !hasRefs) return;
        const uploadedFiles: UploadedFile[] = encryptedResults.map(
          (result) => ({
            attachmentId: result.attachmentId,
            filename: result.filename,
            contentType: result.contentType,
            sizeBytes: result.sizeBytes,
            url: '',
            hasThumbnail: result.microThumbnail.length > 0,
            width: result.width,
            height: result.height,
            microThumbnail: result.microThumbnail,
          }),
        );

        const attachmentMeta =
          encryptedResults.length > 0
            ? new Map(
                encryptedResults.map((r) => [
                  r.attachmentId,
                  {
                    microThumb: r.microThumbnail,
                    filename: r.filename,
                    contentType: r.contentType,
                    animated: r.animated,
                  },
                ]),
              )
            : undefined;

        // Space files ride in the same message as references, rendered as
        // cards alongside the text and uploads.
        const plaintext = buildMessageContent(
          text,
          attachmentMeta,
          hasRefs
            ? pendingRefs.map((e) => ({ entryId: e.id, name: e.name }))
            : undefined,
        );
        const encrypted = await encrypt(plaintext);
        if (!encrypted) throw new Error('Encryption unavailable');
        const encryptedContent = encrypted.data;
        const keyVersion = encrypted.keyVersion;
        await sendMessage({
          channelId,
          encryptedContent,
          keyVersion,
          plaintext,
          uploadedFiles: uploadedFiles.length > 0 ? uploadedFiles : undefined,
          replyToId: replyTo?.id,
          ...extractMentions(text),
        });

        // Clear only what this message carried, wherever it now is: still
        // shown, or set aside because the pane moved on mid-send. Anything
        // staged since stays.
        const sentFiles = new Set(sent.map((f) => f.id));
        const sentRefs = new Set(pendingRefs.map((r) => r.id));
        stash.dropSent(channelId, sentFiles, sentRefs);
        setPendingFiles((prev) =>
          prev.filter((f) => {
            if (!sentFiles.has(f.id)) return true;
            if (f.preview) URL.revokeObjectURL(f.preview);
            return false;
          }),
        );
        setPendingRefs((prev) =>
          prev.filter(
            (r) => !(r.channelId === channelId && sentRefs.has(r.entry.id)),
          ),
        );
        if (replyTo) {
          useMessageStore.getState().setReplyingTo(channelId, null);
        }
      } finally {
        sendAbortRef.current = null;
        finished();
        sendingRef.current = false;
        flushSync(() => setSending(false));
        editorRef.current?.focus();
      }
    },
    [channelId, serverId, encrypt, pendingRefs, patchFile],
  );

  const handleTyping = useCallback(() => {
    gatewaySendTyping(channelId);
  }, [channelId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: cancelReply is a stable local function
  const handleCancel = useCallback(() => {
    if (sendAbortRef.current) {
      sendAbortRef.current.abort();
    } else if (replyingTo) {
      cancelReply();
    }
  }, [replyingTo]);

  const closeAutocomplete = useCallback(() => {
    setAutocomplete({ trigger: null, query: '', range: null });
    setAcSelectedIndex(0);
    editorRef.current?.focus();
  }, []);

  const handleAutocompleteChange = useCallback((state: AutocompleteState) => {
    setAutocomplete(state);
    // Reset selection when query changes (new trigger or filter update)
    setAcSelectedIndex(0);
  }, []);

  const handleAutocompleteArrow = useCallback((direction: 'up' | 'down') => {
    setAcSelectedIndex((i) =>
      direction === 'down' ? i + 1 : Math.max(0, i - 1),
    );
  }, []);

  const handleAutocompleteSelect = useCallback(() => {
    acSelectCurrentRef.current?.();
  }, []);

  // Truncate reply preview text
  const replyMarkdown = useMemo(
    () => (replyingTo ? messagePreviewMarkdown(replyingTo) : ''),
    [replyingTo],
  );
  const replyPreviewText = usePlainText(replyMarkdown, resolvedServerId).slice(
    0,
    100,
  );

  const needsEncryption = true;
  const encryptionPending = needsEncryption && !encryptionReady;
  const encryptionUnavailable =
    needsEncryption && encryptionReady && !isEncrypted;
  // One more file can go on this message: what the paperclip and a paste
  // too long for a message both need.
  const canAttachMore =
    mayAttach &&
    !sending &&
    !disabled &&
    !encryptionPending &&
    pendingFiles.length < MAX_ATTACHMENTS;

  const placeholderText = encryptionPending
    ? 'Setting up encryption\u2026'
    : encryptionUnavailable
      ? 'Encryption unavailable'
      : replyingTo
        ? 'Type a reply\u2026'
        : channelName
          ? `Message #${channelName}`
          : 'Type a message\u2026';

  return (
    <div className="flex-shrink-0 px-2 pt-1 pb-2">
      {/* Encryption retry banner */}
      {encryptionUnavailable && (
        <div className="flex items-center gap-2 mb-2 rounded-md bg-bg-surface px-3 py-1.5 text-sm text-error">
          <span>
            {unavailableReason === 'no-session'
              ? 'Session expired \u2014 log out and back in to restore encryption'
              : 'Waiting for encryption keys \u2014 another member needs to be online'}
          </span>
          {unavailableReason !== 'no-session' && (
            <button
              type="button"
              onClick={retryEncryption}
              className="underline"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {/* Reply preview bar */}
      {replyingTo && (
        <div className="flex items-center gap-2 mb-2 rounded-md bg-bg-surface px-3 py-1.5 text-xs border-l-2 border-accent">
          <span className="text-text-muted flex-1 truncate">
            Replying to{' '}
            <span className="font-medium text-text">{replyAuthorName}</span>
            {replyPreviewText && (
              <span className="text-text-subtle ml-1">
                — {replyPreviewText}
              </span>
            )}
          </span>
          <button
            type="button"
            onClick={cancelReply}
            className="text-text-muted hover:text-text flex-shrink-0"
            title="Cancel reply"
          >
            &#x2715;
          </button>
        </div>
      )}

      <div className="relative">
        {/* GIF picker */}
        {gifPickerQuery !== null && (
          <GifPicker
            initialQuery={gifPickerQuery}
            onSelect={(gifUrl) => {
              setGifPickerQuery(null);
              handleSend(gifUrl).catch(() => {});
            }}
            onClose={() => setGifPickerQuery(null)}
          />
        )}

        {/* Autocomplete popups — keyboard nav handled by prosemirror-autocomplete */}
        {autocomplete.trigger === 'mention' && (
          <MentionPopup
            query={autocomplete.query}
            serverId={resolvedServerId}
            selectedIndex={acSelectedIndex}
            editorRef={editorRef}
            closeAutocomplete={closeAutocomplete}
            acSelectCurrentRef={acSelectCurrentRef}
          />
        )}
        {autocomplete.trigger === 'channel' && (
          <ChannelPopup
            query={autocomplete.query}
            serverId={resolvedServerId}
            selectedIndex={acSelectedIndex}
            editorRef={editorRef}
            closeAutocomplete={closeAutocomplete}
            acSelectCurrentRef={acSelectCurrentRef}
          />
        )}
        {autocomplete.trigger === 'emoji' && (
          <EmojiPopup
            query={autocomplete.query}
            serverId={resolvedServerId}
            selectedIndex={acSelectedIndex}
            editorRef={editorRef}
            closeAutocomplete={closeAutocomplete}
            acSelectCurrentRef={acSelectCurrentRef}
          />
        )}
        {autocomplete.trigger === 'slash' && (
          <SlashCommandAutocomplete
            query={autocomplete.query}
            onSelect={(cmd) => {
              editorRef.current?.clear();
              editorRef.current?.insertText(`/${cmd.name} `);
              closeAutocomplete();
            }}
            onClose={closeAutocomplete}
          />
        )}

        {/* No `accept=`: chat attachments are E2EE, so the server can't
            constrain MIME and any file type is valid. Other file inputs
            (avatars, banners, emoji, soundboard) keep their allowlists
            because their server-side pipelines are purpose-specific. */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileChange}
        />

        <div
          className={`relative flex flex-col rounded-pane-inset border bg-bg-surface transition-[border-color,box-shadow] ${
            fileDropLabel
              ? 'border-accent ring-2 ring-accent/30'
              : 'border-border/50'
          }`}
        >
          {(pendingFiles.length > 0 || pendingRefs.length > 0) && (
            <AttachmentTray
              files={pendingFiles}
              refs={pendingRefs}
              sending={sending}
              onRemove={removeFile}
              onRemoveRef={(id) =>
                setPendingRefs((prev) =>
                  prev.filter(
                    (r) => !(r.channelId === channelId && r.entry.id === id),
                  ),
                )
              }
              onToggleSpoiler={toggleSpoiler}
              onRetry={() => editorRef.current?.send()}
            />
          )}
          {fileDropLabel && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-pane-inset bg-bg-surface/90 text-sm font-medium text-accent animate-fade-in">
              <ImagesIcon size={20} aria-hidden="true" />
              {fileDropLabel}
            </div>
          )}
          <div className="flex items-center min-h-bar max-md:min-h-bar-touch px-1.5">
            {/* Attachment button */}
            <button
              type="button"
              onClick={() => openFileDialog(fileInputRef.current)}
              disabled={!canAttachMore}
              className={`${BAR_BUTTON} text-text-muted hover:text-text disabled:opacity-50`}
              title={
                mayAttach
                  ? 'Attach files'
                  : 'You can’t attach files in this channel'
              }
            >
              <PaperclipIcon
                weight="regular"
                size={BAR_ICON_SIZE}
                aria-hidden="true"
              />
            </button>

            {/* ProseMirror composer editor */}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: click closes emoji panel, editor inside handles keyboard */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: editor inside handles keyboard */}
            <div
              className="flex-1 overflow-y-auto"
              // Same text height as before the bar shrank (mobile 2 x 22px
              // lines, desktop 114px), plus the editor's vertical padding
              // (28px mobile, 20px desktop).
              style={{ maxHeight: isMobile ? '72px' : '134px' }}
              onClick={mobileEmojiOpen ? onMobileEmojiClose : undefined}
            >
              <Suspense
                fallback={
                  <div className={`${COMPOSER_TEXT_PAD} text-text-subtle`}>
                    {placeholderText}
                  </div>
                }
              >
                <ProsemirrorAdapterProvider>
                  <ComposerEditor
                    ref={editorRef}
                    channelId={channelId}
                    padClassName={COMPOSER_TEXT_PAD}
                    onSend={handleSend}
                    onCancel={handleCancel}
                    onTyping={handleTyping}
                    onFilesPasted={addFiles}
                    attachLimit={
                      canAttachMore ? MAX_ATTACHMENT_BYTES : undefined
                    }
                    placeholder={placeholderText}
                    autoFocus={!isMobile}
                    hasFiles={pendingFiles.length > 0 || pendingRefs.length > 0}
                    onAutocompleteChange={handleAutocompleteChange}
                    onAutocompleteArrow={handleAutocompleteArrow}
                    onAutocompleteSelect={handleAutocompleteSelect}
                  />
                </ProsemirrorAdapterProvider>
              </Suspense>
            </div>

            <EmojiPickerButton
              onSelect={(emoji) => {
                if (editorRef.current) insertEmoji(editorRef.current, emoji);
              }}
              onClose={() => editorRef.current?.focus()}
              disabled={sending || disabled}
              serverId={serverId}
              mobileEmojiOpen={mobileEmojiOpen}
              onMobileToggle={onMobileEmojiToggle}
            />

            {/* Mobile send button */}
            {isMobile && (
              <button
                type="button"
                // Prevent the button from stealing focus so the keyboard
                // doesn't briefly dismiss and reopen after sending.
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => editorRef.current?.send()}
                disabled={sending || disabled}
                className={`${BAR_BUTTON} text-accent disabled:text-text-subtle`}
                aria-label="Send message"
              >
                <PaperPlaneRightIcon size={BAR_ICON_SIZE} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Autocomplete popup wrappers — wire acSelectCurrentRef so that
// prosemirror-autocomplete's Enter handler can trigger selection.
// ---------------------------------------------------------------------------

interface PopupWrapperProps {
  query: string;
  serverId?: string;
  selectedIndex: number;
  editorRef: React.RefObject<ComposerEditorHandle | null>;
  closeAutocomplete: () => void;
  acSelectCurrentRef: React.MutableRefObject<(() => void) | null>;
}

function MentionPopup({
  query,
  serverId,
  selectedIndex,
  editorRef,
  closeAutocomplete,
  acSelectCurrentRef,
}: PopupWrapperProps) {
  const itemsRef = useRef<import('./MentionAutocomplete.tsx').MentionItem[]>(
    [],
  );

  const handleSelect = useCallback(
    (item: import('./MentionAutocomplete.tsx').MentionItem) => {
      if (item.type === 'everyone') {
        editorRef.current?.insertMention('', 'everyone');
      } else {
        editorRef.current?.insertMention(item.id, item.type as 'user' | 'role');
      }
      closeAutocomplete();
    },
    [editorRef, closeAutocomplete],
  );

  // Keep acSelectCurrentRef pointing to a function that selects the current item
  acSelectCurrentRef.current = () => {
    const items = itemsRef.current;
    const idx = Math.min(selectedIndex, Math.max(0, items.length - 1));
    if (items[idx]) handleSelect(items[idx]);
  };

  return (
    <MentionAutocomplete
      query={query}
      serverId={serverId}
      selectedIndex={selectedIndex}
      onSelect={handleSelect}
      position={{ bottom: 48, left: 0 }}
      itemsRef={itemsRef}
    />
  );
}

function ChannelPopup({
  query,
  serverId,
  selectedIndex,
  editorRef,
  closeAutocomplete,
  acSelectCurrentRef,
}: PopupWrapperProps) {
  const itemsRef = useRef<import('./ChannelAutocomplete.tsx').ChannelItem[]>(
    [],
  );

  const handleSelect = useCallback(
    (item: import('./ChannelAutocomplete.tsx').ChannelItem) => {
      editorRef.current?.insertChannelLink(item.id);
      closeAutocomplete();
    },
    [editorRef, closeAutocomplete],
  );

  acSelectCurrentRef.current = () => {
    const items = itemsRef.current;
    const idx = Math.min(selectedIndex, Math.max(0, items.length - 1));
    if (items[idx]) handleSelect(items[idx]);
  };

  return (
    <ChannelAutocomplete
      query={query}
      serverId={serverId}
      selectedIndex={selectedIndex}
      onSelect={handleSelect}
      position={{ bottom: 48, left: 0 }}
      itemsRef={itemsRef}
    />
  );
}

function EmojiPopup({
  query,
  serverId,
  selectedIndex,
  editorRef,
  closeAutocomplete,
  acSelectCurrentRef,
}: PopupWrapperProps) {
  const itemsRef = useRef<string[]>([]);

  const handleSelect = useCallback(
    (emoji: string) => {
      if (editorRef.current) insertEmoji(editorRef.current, emoji);
      closeAutocomplete();
    },
    [editorRef, closeAutocomplete],
  );

  acSelectCurrentRef.current = () => {
    const items = itemsRef.current;
    const idx = Math.min(selectedIndex, Math.max(0, items.length - 1));
    if (items[idx]) handleSelect(items[idx]);
  };

  return (
    <EmojiAutocomplete
      query={query}
      serverId={serverId}
      selectedIndex={selectedIndex}
      onSelect={handleSelect}
      position={{ bottom: 48, left: 0 }}
      itemsRef={itemsRef}
    />
  );
}
