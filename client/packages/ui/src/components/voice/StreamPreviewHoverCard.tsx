import type { TrackReference } from '@livekit/components-react';
import { useTracks, VideoTrack } from '@livekit/components-react';
import {
  Permissions,
  useAuthStore,
  useChannelStore,
  useVoiceStore,
} from '@meza/core';
import * as HoverCard from '@radix-ui/react-hover-card';
import { Track } from 'livekit-client';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useChannelPermission } from '../../hooks/useChannelPermission.ts';
import { resolveDisplayName } from '../../hooks/useDisplayName.ts';
import {
  type PreviewStatus,
  useStreamPreview,
} from '../../hooks/useStreamPreview.ts';
import { useVoiceConnection } from '../../hooks/useVoiceConnection.ts';
import { openScreenSharePane } from '../../stores/tiling.ts';
import { mayOfferStreamPreview } from '../../utils/streamPreviewAccess.ts';

const HOVER_OPEN_DELAY_MS = 400;
const HOVER_SWAP_DELAY_MS = 100;
const HOVER_CLOSE_DELAY_MS = 300;

const NOOP_GET_TRACK = () => undefined as TrackReference | undefined;

// ── Context ──────────────────────────────────────────────────────────

interface StreamPreviewContextValue {
  hoveredId: string | null;
  sameChannel: boolean;
  channelId: string;
  onEnter: (participantId: string) => void;
  onLeave: () => void;
  cancelClose: () => void;
  getTrackRef: (participantId: string) => TrackReference | undefined;
  onWatchStream: (participantId: string) => void;
  // Cross-channel preview state (only meaningful when sameChannel is false)
  previewStatus: PreviewStatus;
  previewVideoElement: HTMLVideoElement | null;
}

const StreamPreviewContext = createContext<StreamPreviewContextValue | null>(
  null,
);

// ── Shared hover timer logic ─────────────────────────────────────────

function useHoverState(channelId: string, channelName: string) {
  const watchStream = useWatchStream(channelId, channelName);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const openTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const closeTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const hoveredIdRef = useRef<string | null>(null);
  hoveredIdRef.current = hoveredId;

  useEffect(() => {
    return () => {
      clearTimeout(openTimeoutRef.current);
      clearTimeout(closeTimeoutRef.current);
    };
  }, []);

  const onEnter = useCallback((participantId: string) => {
    clearTimeout(closeTimeoutRef.current);
    clearTimeout(openTimeoutRef.current);
    const delay =
      hoveredIdRef.current !== null ? HOVER_SWAP_DELAY_MS : HOVER_OPEN_DELAY_MS;
    openTimeoutRef.current = setTimeout(() => {
      setHoveredId(participantId);
    }, delay);
  }, []);

  const onLeave = useCallback(() => {
    clearTimeout(openTimeoutRef.current);
    closeTimeoutRef.current = setTimeout(() => {
      setHoveredId(null);
    }, HOVER_CLOSE_DELAY_MS);
  }, []);

  const cancelClose = useCallback(() => {
    clearTimeout(closeTimeoutRef.current);
  }, []);

  // Close the card as the stream opens, rather than leaving it over the pane
  const onWatchStream = useCallback(
    (participantId: string) => {
      clearTimeout(openTimeoutRef.current);
      clearTimeout(closeTimeoutRef.current);
      setHoveredId(null);
      watchStream(participantId).catch(() => {});
    },
    [watchStream],
  );

  return {
    hoveredId,
    setHoveredId,
    onEnter,
    onLeave,
    cancelClose,
    onWatchStream,
  };
}

// ── Same-channel provider ────────────────────────────────────────────

/** Resolves once the voice store has left the 'connecting' state. */
function voiceSettled() {
  return new Promise<void>((resolve) => {
    const done = (status: string) => status !== 'connecting';
    if (done(useVoiceStore.getState().status)) return resolve();
    const unsubscribe = useVoiceStore.subscribe((voice) => {
      if (!done(voice.status)) return;
      unsubscribe();
      resolve();
    });
  });
}

export function useWatchStream(channelId: string, channelName: string) {
  const { connect: voiceConnect } = useVoiceConnection();

  return useCallback(
    async (participantId: string) => {
      const inCall = () => {
        const voice = useVoiceStore.getState();
        return voice.channelId === channelId && voice.status === 'connected';
      };
      if (!inCall()) {
        await voiceConnect(channelId, channelName);
        // A join already under way makes voiceConnect return at once
        if (useVoiceStore.getState().channelId === channelId)
          await voiceSettled();
        // voiceConnect reports its own errors; don't open a pane for a
        // call we never joined.
        if (!inCall()) return;
      }
      openScreenSharePane({
        channelId,
        participantIdentity: participantId,
        participantName: resolveDisplayName(participantId),
      });
    },
    [channelId, channelName, voiceConnect],
  );
}

function SameChannelProvider({
  channelId,
  channelName,
  children,
}: {
  channelId: string;
  channelName: string;
  children: ReactNode;
}) {
  const {
    hoveredId,
    setHoveredId,
    onEnter,
    onLeave,
    cancelClose,
    onWatchStream,
  } = useHoverState(channelId, channelName);

  const allTracks = useTracks([Track.Source.ScreenShare]);
  const screenShareTracks = useMemo(
    () =>
      allTracks.filter((t): t is TrackReference => t.publication !== undefined),
    [allTracks],
  );

  const getTrackRef = useCallback(
    (participantId: string) =>
      screenShareTracks.find((t) => t.participant.identity === participantId),
    [screenShareTracks],
  );

  useEffect(() => {
    if (hoveredId && !getTrackRef(hoveredId)) {
      setHoveredId(null);
    }
  }, [hoveredId, getTrackRef, setHoveredId]);

  const contextValue = useMemo(
    () => ({
      hoveredId,
      sameChannel: true,
      channelId,
      onEnter,
      onLeave,
      cancelClose,
      getTrackRef,
      onWatchStream,
      previewStatus: 'idle' as PreviewStatus,
      previewVideoElement: null,
    }),
    [
      hoveredId,
      channelId,
      onEnter,
      onLeave,
      cancelClose,
      getTrackRef,
      onWatchStream,
    ],
  );

  return (
    <StreamPreviewContext.Provider value={contextValue}>
      {children}
    </StreamPreviewContext.Provider>
  );
}

// ── Cross-channel provider ───────────────────────────────────────────

function CrossChannelProvider({
  channelId,
  channelName,
  children,
}: {
  channelId: string;
  channelName: string;
  children: ReactNode;
}) {
  const { hoveredId, onEnter, onLeave, cancelClose, onWatchStream } =
    useHoverState(channelId, channelName);

  // Single preview connection shared across all triggers in this channel
  const preview = useStreamPreview();
  const { connect: previewConnect, disconnect: previewDisconnect } = preview;

  // Drive connect/disconnect from hoveredId changes
  useEffect(() => {
    if (hoveredId) {
      previewConnect(channelId, hoveredId);
    } else {
      previewDisconnect();
    }
    return () => {
      previewDisconnect();
    };
  }, [hoveredId, channelId, previewConnect, previewDisconnect]);

  const contextValue = useMemo(
    () => ({
      hoveredId,
      sameChannel: false,
      channelId,
      onEnter,
      onLeave,
      cancelClose,
      getTrackRef: NOOP_GET_TRACK,
      onWatchStream,
      previewStatus: preview.status,
      previewVideoElement: preview.videoElement,
    }),
    [
      hoveredId,
      channelId,
      onEnter,
      onLeave,
      cancelClose,
      onWatchStream,
      preview.status,
      preview.videoElement,
    ],
  );

  return (
    <StreamPreviewContext.Provider value={contextValue}>
      {children}
    </StreamPreviewContext.Provider>
  );
}

// ── Public provider facade ───────────────────────────────────────────

export function StreamPreviewTrackProvider({
  channelId,
  channelName,
  sameChannel,
  children,
}: {
  channelId: string;
  channelName: string;
  sameChannel: boolean;
  children: ReactNode;
}) {
  if (sameChannel) {
    return (
      <SameChannelProvider channelId={channelId} channelName={channelName}>
        {children}
      </SameChannelProvider>
    );
  }
  return (
    <CrossChannelProvider channelId={channelId} channelName={channelName}>
      {children}
    </CrossChannelProvider>
  );
}

// ── Trigger (wraps each streaming participant row) ───────────────────

interface TriggerProps {
  participantId: string;
  children: ReactNode;
}

export function StreamPreviewTrigger(props: TriggerProps) {
  const ctx = useContext(StreamPreviewContext);
  if (!ctx) return <>{props.children}</>;
  return ctx.sameChannel ? (
    <PreviewTrigger ctx={ctx} {...props} />
  ) : (
    <CrossChannelTrigger ctx={ctx} {...props} />
  );
}

/** Whether this account has `permission` in a server channel. */
function useOwnChannelPermission(channelId: string, permission: bigint) {
  const serverId = useChannelStore((s) => s.channelToServer[channelId]);
  const userId = useAuthStore((s) => s.user?.id);
  return useChannelPermission(serverId, channelId, userId, permission, false);
}

/** A plain row for someone who couldn't join the channel to watch. */
function CrossChannelTrigger({
  ctx,
  ...props
}: TriggerProps & { ctx: StreamPreviewContextValue }) {
  const { channelId } = ctx;
  const canConnect = useOwnChannelPermission(channelId, Permissions.CONNECT);
  const canView = useOwnChannelPermission(channelId, Permissions.VIEW_CHANNEL);
  const isPrivate = useChannelStore((s) => {
    const serverId = s.channelToServer[channelId];
    return !!s.byServer[serverId ?? '']?.find((c) => c.id === channelId)
      ?.isPrivate;
  });
  if (!mayOfferStreamPreview({ canConnect, canView, isPrivate }))
    return <>{props.children}</>;
  return <PreviewTrigger ctx={ctx} {...props} />;
}

function PreviewTrigger({
  ctx,
  participantId,
  children,
}: TriggerProps & { ctx: StreamPreviewContextValue }) {
  const lastTrackRef = useRef<TrackReference | undefined>(undefined);

  const {
    hoveredId,
    sameChannel,
    onEnter,
    onLeave,
    cancelClose,
    getTrackRef,
    onWatchStream,
    previewStatus,
    previewVideoElement,
  } = ctx;
  const isOpen = hoveredId === participantId;
  const watch = () => onWatchStream(participantId);

  // Same-channel: get track from primary room
  const trackRef =
    isOpen && sameChannel ? getTrackRef(participantId) : undefined;
  if (trackRef) lastTrackRef.current = trackRef;
  const displayTrackRef =
    trackRef ?? (isOpen && sameChannel ? lastTrackRef.current : undefined);

  const hasContent = sameChannel
    ? displayTrackRef !== undefined
    : isOpen &&
      (previewStatus === 'connected' || previewStatus === 'connecting');

  return (
    <HoverCard.Root open={isOpen && hasContent}>
      <HoverCard.Trigger asChild>
        {/* biome-ignore lint/a11y/useSemanticElements: wraps the participant row, which has its own menu; a <button> can't hold it */}
        <div
          role="button"
          tabIndex={0}
          className="cursor-pointer"
          onMouseEnter={() => onEnter(participantId)}
          onMouseLeave={onLeave}
          // Events from the row's portalled context menu bubble here too
          onClick={(e) => {
            if (e.currentTarget.contains(e.target as Node)) watch();
          }}
          onKeyDown={(e) => {
            if (
              e.target === e.currentTarget &&
              (e.key === 'Enter' || e.key === ' ')
            ) {
              e.preventDefault();
              watch();
            }
          }}
        >
          {children}
        </div>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          side="right"
          sideOffset={8}
          collisionPadding={16}
          className="z-50 overflow-hidden rounded-lg border border-border bg-bg-overlay shadow-lg data-[state=open]:animate-scale-in data-[state=closed]:animate-scale-out"
          onPointerEnter={cancelClose}
          onPointerLeave={onLeave}
        >
          <WatchStreamWrapper onWatch={watch}>
            {sameChannel && displayTrackRef ? (
              <SameChannelPreview trackRef={displayTrackRef} />
            ) : !sameChannel && isOpen ? (
              <CrossChannelPreview
                videoElement={previewVideoElement}
                status={previewStatus}
              />
            ) : null}
          </WatchStreamWrapper>
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  );
}

// ── Watch Stream overlay ─────────────────────────────────────────────

function WatchStreamWrapper({
  onWatch,
  children,
}: {
  onWatch: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onWatch}
      className="group relative cursor-pointer"
    >
      {children}
      <div className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-150 group-hover:bg-black/50">
        <span className="text-sm font-medium text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100">
          Watch Stream
        </span>
      </div>
    </button>
  );
}

// ── Preview content components ───────────────────────────────────────

function SameChannelPreview({ trackRef }: { trackRef: TrackReference }) {
  return (
    <div className="relative aspect-video w-80 overflow-hidden bg-bg-overlay">
      <div className="absolute inset-0 animate-shimmer bg-gradient-to-r from-bg-overlay via-bg-hover to-bg-overlay bg-[length:200%_100%]" />
      <VideoTrack
        trackRef={trackRef}
        muted
        className="absolute inset-0 h-full w-full object-contain"
      />
    </div>
  );
}

function CrossChannelPreview({
  videoElement,
  status,
}: {
  videoElement: HTMLVideoElement | null;
  status: PreviewStatus;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !videoElement) return;

    videoElement.className = 'absolute inset-0 h-full w-full object-contain';
    videoElement.muted = true;
    container.appendChild(videoElement);

    return () => {
      if (container.contains(videoElement)) {
        container.removeChild(videoElement);
      }
      videoElement.pause();
      videoElement.srcObject = null;
    };
  }, [videoElement]);

  return (
    <div
      ref={containerRef}
      className="relative aspect-video w-80 overflow-hidden bg-bg-overlay"
    >
      {status !== 'connected' && (
        <div className="absolute inset-0 animate-shimmer bg-gradient-to-r from-bg-overlay via-bg-hover to-bg-overlay bg-[length:200%_100%]" />
      )}
      {status === 'error' && (
        <div className="absolute inset-0 flex items-center justify-center">
          <span className="text-xs text-text-muted">Preview unavailable</span>
        </div>
      )}
    </div>
  );
}
