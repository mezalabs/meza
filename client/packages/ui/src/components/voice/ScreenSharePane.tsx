import {
  useRemoteParticipants,
  useRoomContext,
  useTracks,
  VideoTrack,
} from '@livekit/components-react';
import type { PaneId, ViewerQuality } from '@meza/core';
import {
  useAudioSettingsStore,
  useChannelStore,
  useStreamSettingsStore,
} from '@meza/core';
import {
  MonitorIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
} from '@phosphor-icons/react';
import {
  ConnectionState,
  type RemoteParticipant,
  Track,
  VideoQuality,
} from 'livekit-client';
import { useEffect, useState } from 'react';
import { useDisplayName } from '../../hooks/useDisplayName.ts';
import {
  applyScreenShareAudioVolume,
  streamVolumeOf,
  useStreamAudioStore,
} from '../../stores/streamAudio.ts';
import { useTilingStore } from '../../stores/tiling.ts';
import { viewerQualityToVideoQuality } from '../../utils/streamPresets.ts';
import {
  CHROME_ATTR,
  useOverlayChrome,
  usePaneChromeShown,
  usePinPaneChrome,
} from '../shell/paneChrome.ts';

const encoder = new TextEncoder();
const STREAM_VIEWER_TOPIC = 'meza:stream-viewer';
const LEAVE_DEFER_MS = 100;
const JOIN_MESSAGE = encoder.encode(JSON.stringify({ type: 'join' }));
const LEAVE_MESSAGE = encoder.encode(JSON.stringify({ type: 'leave' }));

// When a panel is moved/swapped, React unmounts then remounts the component
// in the same commit — the deferred leave gets cancelled by the new mount,
// preventing spurious join/leave sounds for the streamer.
const pendingLeaves = new Map<string, ReturnType<typeof setTimeout>>();

interface ScreenSharePaneProps {
  paneId: PaneId;
  participantIdentity: string;
  channelId: string;
}

export function ScreenSharePane({
  paneId,
  participantIdentity,
  channelId,
}: ScreenSharePaneProps) {
  const tracks = useTracks([Track.Source.ScreenShare]);
  const track = tracks.find(
    (t) => t.participant.identity === participantIdentity,
  );
  const remoteParticipants = useRemoteParticipants();
  const participant = remoteParticipants.find(
    (p) => p.identity === participantIdentity,
  );

  // Resolve serverId from channelId for display name lookup
  const serverId = useChannelStore((s) => {
    for (const [sId, channels] of Object.entries(s.byServer)) {
      if (channels.some((c) => c.id === channelId)) return sId;
    }
    return undefined;
  });
  const displayName = useDisplayName(participantIdentity, serverId);

  const room = useRoomContext();

  // The pane's overlay header stays up until there is a picture to clear it for.
  const trackSid = track?.publication.trackSid;
  const [firstFrameSid, setFirstFrameSid] = useState<string>();
  usePinPaneChrome(!trackSid || firstFrameSid !== trackSid);
  // Outside an overlay-header pane (mobile), the controls hide on their own.
  const paneChromeShown = usePaneChromeShown();
  const ownChrome = useOverlayChrome(paneChromeShown === null, false);
  const controlsShown = paneChromeShown ?? ownChrome.shown;

  useEffect(() => {
    // Cancel any pending leave for this participant (happens during panel moves)
    const pendingLeave = pendingLeaves.get(participantIdentity);
    if (pendingLeave) {
      clearTimeout(pendingLeave);
      pendingLeaves.delete(participantIdentity);
    } else {
      // Genuinely new viewer — notify the streamer
      room.localParticipant
        .publishData(JOIN_MESSAGE, {
          reliable: true,
          topic: STREAM_VIEWER_TOPIC,
          destinationIdentities: [participantIdentity],
        })
        .catch(() => {}); // best-effort — may fail during teardown
    }

    return () => {
      // Defer the leave to allow panel-move remounts to cancel it
      const timer = setTimeout(() => {
        pendingLeaves.delete(participantIdentity);
        if (
          room.state === ConnectionState.Connected ||
          room.state === ConnectionState.Reconnecting
        ) {
          room.localParticipant
            .publishData(LEAVE_MESSAGE, {
              reliable: true,
              topic: STREAM_VIEWER_TOPIC,
              destinationIdentities: [participantIdentity],
            })
            .catch(() => {}); // best-effort — may fail during teardown
        }
      }, LEAVE_DEFER_MS);
      pendingLeaves.set(participantIdentity, timer);
    };
  }, [room, participantIdentity]);

  if (!track) {
    return (
      <div className="flex flex-1 min-h-0 min-w-0 flex-col items-center justify-center gap-3 bg-bg-base">
        <MonitorIcon
          size={24}
          className="text-text-subtle"
          aria-hidden="true"
        />
        <p className="text-sm text-text-muted">Stream ended</p>
        <button
          type="button"
          onClick={() => useTilingStore.getState().closePane(paneId)}
          className="rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text hover:bg-bg-elevated transition-colors"
        >
          Close
        </button>
      </div>
    );
  }

  return (
    <div
      className="relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden bg-black"
      {...ownChrome.handlers}
    >
      <VideoTrack
        trackRef={track}
        className="h-full w-full object-contain"
        onLoadedData={() => setFirstFrameSid(trackSid)}
      />
      {/* These controls fade with the pane's header, where there is one. */}
      <div
        {...{ [CHROME_ATTR]: '' }}
        className={`absolute bottom-0 inset-x-0 flex items-center gap-2 bg-gradient-to-t from-black/80 to-transparent px-3 py-2 transition-opacity duration-200 motion-reduce:transition-none ${
          controlsShown ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <StreamAudioControl
          participant={participant}
          displayName={displayName}
        />
        <StreamQualitySelector participant={participant} />
        <span className="ml-auto text-xs text-white/60">{displayName}</span>
      </div>
    </div>
  );
}

/**
 * Mute and volume for the stream's audio on this device. The volume is kept
 * per sharer, as per-user voice volumes are; muting stays per viewing, so a
 * stream starts silent until unmuted.
 */
function StreamAudioControl({
  participant,
  displayName,
}: {
  participant: RemoteParticipant | undefined;
  displayName: string;
}) {
  const identity = participant?.identity;
  const listening = useStreamAudioStore(
    (s) => !!identity && !!s.listening[identity],
  );
  const volume = useAudioSettingsStore((s) =>
    identity ? streamVolumeOf(s.streamVolumes, identity) : 1,
  );

  // Closing the stream stops listening, so a later share from the same
  // person starts silent again instead of playing with no Mute button.
  useEffect(() => {
    if (!participant) return;
    return () => {
      useStreamAudioStore.getState().setListening(participant.identity, false);
      applyScreenShareAudioVolume(participant);
    };
  }, [participant]);

  if (!participant) return null;

  const setListening = (on: boolean) => {
    useStreamAudioStore.getState().setListening(participant.identity, on);
    applyScreenShareAudioVolume(participant);
  };
  const setVolume = (v: number) => {
    useAudioSettingsStore.getState().setStreamVolume(participant.identity, v);
    applyScreenShareAudioVolume(participant);
  };

  const percent = listening ? Math.round(volume * 100) : 0;
  const silent = percent === 0;
  const label = silent ? 'Unmute stream audio' : 'Mute stream audio';

  // A stream turned down to 0% reads as muted, so unmuting it brings the
  // volume back up too.
  const toggle = () => {
    if (!silent) return setListening(false);
    if (Math.round(volume * 100) === 0) setVolume(1);
    setListening(true);
  };

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={toggle}
        aria-label={label}
        title={label}
        className="flex size-hit max-md:size-hit-touch items-center justify-center rounded-sm text-white/80 transition-colors hover:bg-white/10 hover:text-white"
      >
        {silent ? (
          <SpeakerSlashIcon size={16} aria-hidden="true" />
        ) : (
          <SpeakerHighIcon size={16} aria-hidden="true" />
        )}
      </button>
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={percent}
        onChange={(e) => {
          const v = Number(e.target.value) / 100;
          setVolume(v);
          // Turning a muted stream up unmutes it.
          if (!listening && v > 0) setListening(true);
        }}
        aria-label={`Stream volume for ${displayName}`}
        aria-valuetext={listening ? `${percent}%` : 'Muted'}
        className="w-24 accent-accent"
      />
      <span className="w-9 text-xs tabular-nums text-white/60">{percent}%</span>
    </div>
  );
}

function StreamQualitySelector({
  participant,
}: {
  participant: RemoteParticipant | undefined;
}) {
  const defaultQuality = useStreamSettingsStore((s) => s.defaultQuality);
  const [quality, setQuality] = useState<ViewerQuality>(defaultQuality);

  // Find the screen share track publication
  const publication = participant?.getTrackPublication(
    Track.Source.ScreenShare,
  );

  // Only show if the track is simulcasted
  if (!publication?.simulcasted) return null;

  const handleChange = (newQuality: ViewerQuality) => {
    setQuality(newQuality);
    const videoQuality = viewerQualityToVideoQuality(newQuality);
    if (videoQuality !== null) {
      publication.setVideoQuality(videoQuality);
    } else {
      // 'auto' — reset to HIGH and let adaptive stream handle it
      publication.setVideoQuality(VideoQuality.HIGH);
    }
  };

  return (
    <select
      value={quality}
      onChange={(e) => handleChange(e.target.value as ViewerQuality)}
      className="rounded-md bg-white/20 px-2 py-1 text-sm text-white hover:bg-white/30 transition-colors"
      aria-label="Stream quality"
    >
      <option value="auto">Auto</option>
      <option value="high">High</option>
      <option value="medium">Medium</option>
      <option value="low">Low</option>
    </select>
  );
}
