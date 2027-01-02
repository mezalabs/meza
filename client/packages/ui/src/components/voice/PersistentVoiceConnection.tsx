import {
  LiveKitRoom,
  RoomAudioRenderer,
  useRoomContext,
  useTracks,
} from '@livekit/components-react';
import {
  participantGain,
  playSound,
  type RoomParticipant,
  roomDisconnectedSound,
  startsMuted,
  streamViewerSound,
  useAudioSettingsStore,
  useGatewayStore,
  useStreamSettingsStore,
  useToastStore,
  useVoiceParticipantsStore,
  useVoiceStore,
} from '@meza/core';
import type {
  LocalAudioTrack,
  LocalTrackPublication,
  Participant,
  RemoteAudioTrack,
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  TrackPublication,
} from 'livekit-client';
import {
  ConnectionState,
  type DataPacket_Kind,
  ExternalE2EEKeyProvider,
  LocalVideoTrack,
  RoomEvent,
  Track,
} from 'livekit-client';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  preloadRnnoiseWorklet,
  RnnoiseTrackProcessor,
} from '../../audio/rnnoise-processor.ts';
import {
  initVoiceRejoin,
  isRejoinConnecting,
  onVoiceRoomConnected,
  onVoiceRoomDisconnected,
  saveVoiceSession,
} from '../../hooks/voiceRejoin.ts';
import { useScreenShareModeStore } from '../../stores/screenShareMode.ts';
import {
  applyScreenShareAudioVolume,
  bufferScreenShare,
  useStreamAudioStore,
} from '../../stores/streamAudio.ts';
import { publishedShare } from '../../utils/publishedShare.ts';
import { controlScreenShare } from '../../utils/screenShareController.ts';
import {
  createViewerTracker,
  STREAM_VIEWER_TOPIC,
} from '../../utils/streamViewers.ts';
import { applyViewerQuality } from '../../utils/viewerQuality.ts';
import {
  getVoiceRoom,
  restoreVoiceControls,
  setVoiceRoom,
} from '../../utils/voiceControls.ts';
import { createVoiceKey } from '../../utils/voiceKey.ts';

// --- E2EE setup ---

/** Module-level key provider — survives channel switches, cleared on logout. */
const e2eeKeyProvider = new ExternalE2EEKeyProvider({
  ratchetWindowSize: 0, // disabled — no ratchet coordination protocol
  failureTolerance: 10,
});

function createE2EEWorker() {
  return new Worker(new URL('livekit-client/e2ee-worker', import.meta.url), {
    type: 'module',
  });
}

/** The key for the current call. Set it before LiveKitRoom connects. */
export const voiceKey = createVoiceKey((key) => e2eeKeyProvider.setKey(key));

/**
 * Hang up, then clear the E2EE key material. Call when leaving a call, and from
 * session teardown alongside clearChannelKeyCache().
 */
export function resetE2EEKeyProvider() {
  void voiceKey.clearAfter(getVoiceRoom()?.disconnect());
}

/** Microphone capture settings from the audio settings. */
function micCaptureOptions(s: {
  inputDeviceId: string | null;
  noiseCancellationMode: string;
  echoCancellation: boolean;
  autoGainControl: boolean;
}) {
  return {
    deviceId: s.inputDeviceId ? { ideal: s.inputDeviceId } : undefined,
    // 'standard' uses the browser's own; 'giga' and 'off' turn it off.
    noiseSuppression: s.noiseCancellationMode === 'standard',
    echoCancellation: s.echoCancellation,
    autoGainControl: s.autoGainControl,
  };
}

/** Applies per-user and global output volumes to a remote participant. */
function applyParticipantVolume(participant: RemoteParticipant) {
  const gain = participantGain(
    useAudioSettingsStore.getState(),
    participant.identity,
    useVoiceStore.getState().isDeafened,
  );
  try {
    participant.setVolume(gain);
  } catch {
    // GainNode may not be ready if the track is still attaching
  }
}

/** The volume others' soundboard sounds play at here: 0 while muted. */
function incomingSoundboardVolume(): number {
  const { soundboardVolume, soundboardMuted } =
    useAudioSettingsStore.getState();
  return soundboardMuted ? 0 : soundboardVolume;
}

/** Applies soundboard volume to Unknown-source audio tracks on a remote participant. */
function applySoundboardVolume(participant: RemoteParticipant) {
  const volume = incomingSoundboardVolume();
  for (const pub of participant.trackPublications.values()) {
    if (pub.source === Track.Source.Unknown && pub.audioTrack) {
      (pub.audioTrack as RemoteAudioTrack).setVolume(volume);
    }
  }
}

/** Invisible component that listens to LiveKit room events and syncs them to the voice store. */
function VoiceEventHandler() {
  const room = useRoomContext();

  // Expose the room instance for imperative access (keybind-driven mute/deafen).
  useEffect(() => {
    setVoiceRoom(room);
    return () => setVoiceRoom(null);
  }, [room]);

  // Streams start silent again in the next call. A switch between channels
  // keeps this handler and the Room, so key it by channel, not by room.
  const channelId = useVoiceStore((s) => s.channelId);
  useEffect(() => {
    void channelId;
    return () => useStreamAudioStore.getState().reset();
  }, [channelId]);

  // Enable E2EE on the room — setupE2EE() in the Room constructor only
  // configures the infrastructure (worker, key provider), but the local
  // participant's encryptionType stays NONE until setE2EEEnabled(true) is
  // called, which tells the worker to actually encrypt frames.
  useEffect(() => {
    room.setE2EEEnabled(true).catch(() => {});
  }, [room]);

  useEffect(() => {
    // Make the sidebar's list for this channel the room's own. Participants
    // already in the room when we join come in the join response, which
    // livekit-client deliberately does not announce with
    // ParticipantConnected, so this is the only way a joiner learns of them;
    // after a reconnect it also catches joins and leaves that were missed.
    // Membership, remote mute and screen share only: deafen and the local
    // mute have handlers of their own.
    const syncRoomParticipants = () => {
      const channelId = useVoiceStore.getState().channelId;
      if (!channelId || room.state !== ConnectionState.Connected) return;
      const participants: RoomParticipant[] = [];
      if (room.localParticipant.identity) {
        participants.push({ userId: room.localParticipant.identity });
      }
      for (const p of room.remoteParticipants.values()) {
        if (!p.identity || p.identity.startsWith('preview:')) continue;
        participants.push({
          userId: p.identity,
          isMuted: !p.isMicrophoneEnabled,
          isStreamingVideo: p.isScreenShareEnabled,
        });
      }
      useVoiceParticipantsStore.getState().syncRoom(channelId, participants);
    };

    const onConnected = () => {
      syncRoomParticipants();
      const { restore } = useVoiceStore.getState();
      if (restore) {
        restoreVoiceControls(
          room,
          restore,
          micCaptureOptions(useAudioSettingsStore.getState()),
        );
      }
      onVoiceRoomConnected();
    };

    const onReconnecting = () => {
      useVoiceStore.getState().setReconnecting();
    };
    const onReconnected = () => {
      syncRoomParticipants();
      // A full reconnect is a new connection, with a new id to record.
      saveVoiceSession();
      const voiceState = useVoiceStore.getState();
      if (voiceState.livekitUrl && voiceState.livekitToken) {
        voiceState.setConnected(
          voiceState.livekitUrl,
          voiceState.livekitToken,
          voiceState.canScreenShare,
          voiceState.canUseSoundboard,
        );
      }

      // Reapply audio settings after reconnection
      const audioState = useAudioSettingsStore.getState();
      if (audioState.inputDeviceId) {
        room
          .switchActiveDevice('audioinput', audioState.inputDeviceId)
          .catch(() => {});
      }
      if (audioState.outputDeviceId) {
        room
          .switchActiveDevice('audiooutput', audioState.outputDeviceId)
          .catch(() => {});
      }
      // Reapply output volumes. Reconnect can rebind the HTMLMediaElement
      // and drop the ScreenShareAudio gain, so re-assert the viewer's choice.
      for (const p of room.remoteParticipants.values()) {
        applyParticipantVolume(p);
        applySoundboardVolume(p);
        applyScreenShareAudioVolume(p);
      }
    };

    // Screen share audio plays only once the viewer unmutes it.
    // Apply default viewer quality for screen share video tracks.
    const onTrackSubscribed = (
      track: RemoteTrack,
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (track.source === Track.Source.ScreenShareAudio) {
        applyScreenShareAudioVolume(participant);
      }
      if (
        track.source === Track.Source.ScreenShareAudio ||
        track.source === Track.Source.ScreenShare
      ) {
        bufferScreenShare(participant);
      }
      if (
        track.source === Track.Source.Unknown &&
        track.kind === Track.Kind.Audio
      ) {
        applySoundboardVolume(participant);
      }
      if (track.source === Track.Source.ScreenShare) {
        const { defaultQuality } = useStreamSettingsStore.getState();
        applyViewerQuality(publication, defaultQuality);
      }
    };

    const onParticipantConnected = (participant: RemoteParticipant) => {
      // Ignore hidden preview participants — they should be invisible.
      if (participant.identity.startsWith('preview:')) return;

      applyParticipantVolume(participant);
      applySoundboardVolume(participant);
      // Play voice-join sound for non-self participants
      playSound('voice-join');
      // Optimistic: add participant to sidebar immediately
      const channelId = useVoiceStore.getState().channelId;
      if (channelId) {
        useVoiceParticipantsStore.getState().upsertParticipant(channelId, {
          userId: participant.identity,
          isMuted: !participant.isMicrophoneEnabled,
          isDeafened: false,
          isStreamingVideo: participant.isScreenShareEnabled,
        });
      }
    };

    // Last encryption status LiveKit reported per participant, for the
    // downgrade warning. The lock itself reads LiveKit directly
    // (useIsEncrypted in VoicePanel).
    const lastEncrypted = new Map<string, boolean>();
    const streamViewers = createViewerTracker();

    const onParticipantDisconnected = (_participant: RemoteParticipant) => {
      // A rejoin starts unencrypted; don't compare it with this session.
      lastEncrypted.delete(_participant.identity);
      streamViewers.forget(_participant.identity);
      // Ignore hidden preview participants — they should be invisible.
      if (_participant.identity.startsWith('preview:')) return;

      playSound('voice-leave');
      // Optimistic: remove participant from sidebar immediately
      const channelId = useVoiceStore.getState().channelId;
      if (channelId) {
        useVoiceParticipantsStore
          .getState()
          .removeParticipant(channelId, _participant.identity);
      }
    };

    // Sync track mute/unmute to participants store for instant sidebar updates
    const onTrackMuted = (
      _publication: TrackPublication,
      participant: Participant,
    ) => {
      const channelId = useVoiceStore.getState().channelId;
      if (!channelId) return;
      if (_publication.source === Track.Source.Microphone) {
        useVoiceParticipantsStore
          .getState()
          .updateParticipant(channelId, participant.identity, {
            isMuted: true,
          });
        if (participant.isLocal) saveVoiceSession();
      }
    };

    const onTrackUnmuted = (
      _publication: TrackPublication,
      participant: Participant,
    ) => {
      const channelId = useVoiceStore.getState().channelId;
      if (!channelId) return;
      if (_publication.source === Track.Source.Microphone) {
        useVoiceParticipantsStore
          .getState()
          .updateParticipant(channelId, participant.identity, {
            isMuted: false,
          });
        if (participant.isLocal) saveVoiceSession();
      }
    };

    // Stream sounds + sidebar sync: local publish/unpublish for your own stream
    const onLocalTrackPublished = (publication: LocalTrackPublication) => {
      if (publication.source === Track.Source.Microphone) saveVoiceSession();
      if (publication.source !== Track.Source.ScreenShare) return;
      const channelId = useVoiceStore.getState().channelId;
      if (channelId) {
        useVoiceParticipantsStore
          .getState()
          .updateParticipant(channelId, room.localParticipant.identity, {
            isStreamingVideo: true,
          });
      }
      playSound('stream-start');
    };

    const onLocalTrackUnpublished = (publication: LocalTrackPublication) => {
      if (publication.source !== Track.Source.ScreenShare) return;
      const channelId = useVoiceStore.getState().channelId;
      if (channelId) {
        useVoiceParticipantsStore
          .getState()
          .updateParticipant(channelId, room.localParticipant.identity, {
            isStreamingVideo: false,
          });
      }
      playSound('stream-end');
    };

    // Stream sounds + sidebar sync: remote participant starts/stops streaming
    const onTrackPublished = (
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (publication.source !== Track.Source.ScreenShare) return;
      const channelId = useVoiceStore.getState().channelId;
      if (channelId) {
        useVoiceParticipantsStore
          .getState()
          .updateParticipant(channelId, participant.identity, {
            isStreamingVideo: true,
          });
      }
      playSound('stream-start');
    };

    const onTrackUnpublished = (
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (publication.source !== Track.Source.ScreenShare) return;
      const channelId = useVoiceStore.getState().channelId;
      if (channelId) {
        useVoiceParticipantsStore
          .getState()
          .updateParticipant(channelId, participant.identity, {
            isStreamingVideo: false,
          });
      }
      playSound('stream-end');
    };

    // Stream viewer sounds: viewers tell you when they open or close your
    // stream, about the share that is live now and no other.
    const onDataReceived = (
      payload: Uint8Array,
      participant?: RemoteParticipant,
      _kind?: DataPacket_Kind,
      topic?: string,
    ) => {
      if (topic !== STREAM_VIEWER_TOPIC) return;
      const ownSid = room.localParticipant.getTrackPublication(
        Track.Source.ScreenShare,
      )?.trackSid;
      playSound(
        streamViewerSound(
          streamViewers.receive(payload, participant?.identity, ownSid),
        ),
      );
    };

    room.on(RoomEvent.Connected, onConnected);
    room.on(RoomEvent.Reconnecting, onReconnecting);
    room.on(RoomEvent.Reconnected, onReconnected);
    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    room.on(RoomEvent.ParticipantConnected, onParticipantConnected);
    room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
    room.on(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
    room.on(RoomEvent.LocalTrackUnpublished, onLocalTrackUnpublished);
    room.on(RoomEvent.TrackPublished, onTrackPublished);
    room.on(RoomEvent.TrackUnpublished, onTrackUnpublished);
    room.on(RoomEvent.DataReceived, onDataReceived);
    room.on(RoomEvent.TrackMuted, onTrackMuted);
    room.on(RoomEvent.TrackUnmuted, onTrackUnmuted);

    // --- E2EE event listeners ---

    let e2eeErrorCount = 0;

    const onEncryptionStatusChanged = (
      enabled: boolean,
      participant?: Participant,
    ) => {
      if (!participant) return;

      // Only warn when a previously-encrypted participant loses encryption,
      // not during the initial handshake (where status starts as false).
      const wasEncrypted = lastEncrypted.get(participant.identity) ?? false;
      lastEncrypted.set(participant.identity, enabled);
      if (!enabled) {
        if (wasEncrypted) {
          useToastStore
            .getState()
            .addToast(
              `${participant.identity} is no longer using encryption`,
              'warning',
            );
        }
      }
    };

    const onEncryptionError = (error: Error) => {
      e2eeErrorCount++;
      if (e2eeErrorCount <= 10) {
        console.error('[E2EE] Encryption error:', error);
      }
      if (e2eeErrorCount === 10) {
        useToastStore
          .getState()
          .addToast(
            'Encryption issue \u2014 please rejoin the voice channel',
            'error',
          );
      }
    };

    room.on(
      RoomEvent.ParticipantEncryptionStatusChanged,
      onEncryptionStatusChanged,
    );
    room.on(RoomEvent.EncryptionError, onEncryptionError);

    // This mounts as the join starts, before the room connects, so the
    // room is usually still empty here and onConnected does the work. A
    // remount on a connected room (React Strict Mode) has missed Connected.
    for (const p of room.remoteParticipants.values()) {
      if (!p.identity || p.identity.startsWith('preview:')) continue;
      // Their status event may have fired before we subscribed.
      lastEncrypted.set(p.identity, p.isEncrypted);
    }
    syncRoomParticipants();

    return () => {
      room.off(RoomEvent.Connected, onConnected);
      room.off(RoomEvent.Reconnecting, onReconnecting);
      room.off(RoomEvent.Reconnected, onReconnected);
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      room.off(RoomEvent.ParticipantConnected, onParticipantConnected);
      room.off(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
      room.off(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
      room.off(RoomEvent.LocalTrackUnpublished, onLocalTrackUnpublished);
      room.off(RoomEvent.TrackPublished, onTrackPublished);
      room.off(RoomEvent.TrackUnpublished, onTrackUnpublished);
      room.off(RoomEvent.DataReceived, onDataReceived);
      room.off(RoomEvent.TrackMuted, onTrackMuted);
      room.off(RoomEvent.TrackUnmuted, onTrackUnmuted);
      room.off(
        RoomEvent.ParticipantEncryptionStatusChanged,
        onEncryptionStatusChanged,
      );
      room.off(RoomEvent.EncryptionError, onEncryptionError);
    };
  }, [room]);

  return null;
}

/** Syncs audio settings store changes to the LiveKit room. */
function AudioSettingsSync() {
  const room = useRoomContext();

  const inputDeviceId = useAudioSettingsStore((s) => s.inputDeviceId);
  const outputDeviceId = useAudioSettingsStore((s) => s.outputDeviceId);
  const noiseCancellationMode = useAudioSettingsStore(
    (s) => s.noiseCancellationMode,
  );
  const gigaThreshold = useAudioSettingsStore((s) => s.gigaThreshold);
  const echoCancellation = useAudioSettingsStore((s) => s.echoCancellation);
  const autoGainControl = useAudioSettingsStore((s) => s.autoGainControl);
  const outputVolume = useAudioSettingsStore((s) => s.outputVolume);
  const perUserVolumes = useAudioSettingsStore((s) => s.perUserVolumes);
  const locallyMuted = useAudioSettingsStore((s) => s.locallyMuted);
  const soundboardVolume = useAudioSettingsStore((s) => s.soundboardVolume);
  const soundboardMuted = useAudioSettingsStore((s) => s.soundboardMuted);

  // Derive browser-native noiseSuppression from the cancellation mode
  const noiseSuppression = noiseCancellationMode === 'standard';

  // Track first render to avoid switching devices on mount
  const isFirstRender = useRef(true);

  // Track the current processor instance for cleanup
  const processorRef = useRef<RnnoiseTrackProcessor | null>(null);
  // Debounce timer for processor pipeline changes
  const processorTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Get local mic track via useTracks for stable references (avoids infinite re-renders)
  const tracks = useTracks([Track.Source.Microphone], {
    onlySubscribed: false,
  });
  const localMicTrack = tracks.find((t) => t.participant.isLocal)?.publication
    ?.track as LocalAudioTrack | undefined;

  /** Attach or detach the RNNoise processor based on the current mode. */
  const syncProcessor = useCallback(
    async (track: LocalAudioTrack | undefined, mode: string) => {
      if (mode === 'giga' && track) {
        // Already attached? Skip.
        if (
          processorRef.current &&
          track.getProcessor() === processorRef.current
        ) {
          return;
        }
        try {
          const processor = new RnnoiseTrackProcessor();
          await track.setProcessor(processor);
          processor.setThreshold(
            useAudioSettingsStore.getState().gigaThreshold / 100,
          );
          processorRef.current = processor;
        } catch (err) {
          // WASM/worklet load failed — fall back to Standard
          console.error('[GIGA] RNNoise processor failed to load:', err);
          useAudioSettingsStore.getState().setNoiseCancellationMode('standard');
          useToastStore
            .getState()
            .addToast(
              'GIGA noise cancellation unavailable \u2014 using Standard mode',
              'warning',
            );
        }
      } else {
        // Detach processor if active
        if (processorRef.current) {
          try {
            await localMicTrack?.stopProcessor();
          } catch {
            // Track may already be stopped
          }
          processorRef.current = null;
        }
      }
    },
    [localMicTrack],
  );

  // Live input device switching
  useEffect(() => {
    if (isFirstRender.current) return;
    if (inputDeviceId) {
      room.switchActiveDevice('audioinput', inputDeviceId).catch(() => {});
    }
  }, [room, inputDeviceId]);

  // Live output device switching
  useEffect(() => {
    if (isFirstRender.current) return;
    if (outputDeviceId) {
      room.switchActiveDevice('audiooutput', outputDeviceId).catch(() => {});
    }
  }, [room, outputDeviceId]);

  // Live audio processing changes — restart mic track with new constraints
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    if (room.localParticipant.isMicrophoneEnabled) {
      room.localParticipant
        .setMicrophoneEnabled(true, {
          noiseSuppression,
          echoCancellation,
          autoGainControl,
        })
        .catch(() => {});
    }
  }, [room, noiseSuppression, echoCancellation, autoGainControl]);

  // RNNoise processor lifecycle: attach/detach based on mode and track presence
  useEffect(() => {
    // Debounce to handle rapid toggling (300ms)
    clearTimeout(processorTimerRef.current);
    processorTimerRef.current = setTimeout(() => {
      syncProcessor(localMicTrack, noiseCancellationMode);
    }, 300);

    return () => clearTimeout(processorTimerRef.current);
  }, [localMicTrack, noiseCancellationMode, syncProcessor]);

  // Sync GIGA threshold to the active processor
  useEffect(() => {
    processorRef.current?.setThreshold(gigaThreshold / 100);
  }, [gigaThreshold]);

  // Cleanup processor on unmount
  useEffect(() => {
    return () => {
      processorRef.current?.destroy();
      processorRef.current = null;
    };
  }, []);

  // Apply output, per-user and mute-for-me volumes to all remote
  // participants whenever any of them changes, from whichever menu or panel.
  useEffect(() => {
    void outputVolume;
    void perUserVolumes;
    void locallyMuted;
    for (const p of room.remoteParticipants.values()) {
      applyParticipantVolume(p);
      applyScreenShareAudioVolume(p);
    }
  }, [room, outputVolume, perUserVolumes, locallyMuted]);

  // Apply soundboard volume (or mute) to Unknown-source tracks
  // biome-ignore lint/correctness/useExhaustiveDependencies: both only trigger a reapply
  useEffect(() => {
    for (const p of room.remoteParticipants.values()) applySoundboardVolume(p);
  }, [room, soundboardVolume, soundboardMuted]);

  return null;
}

/** The local screen share's video track, kept current as shares start and stop. */
function useLocalScreenShareTrack(): LocalVideoTrack | undefined {
  const room = useRoomContext();
  const read = useCallback(() => {
    const track = room.localParticipant.getTrackPublication(
      Track.Source.ScreenShare,
    )?.track;
    return track instanceof LocalVideoTrack ? track : undefined;
  }, [room]);
  const [track, setTrack] = useState(read);

  useEffect(() => {
    const update = () => setTrack(read());
    update();
    room.on(RoomEvent.LocalTrackPublished, update);
    room.on(RoomEvent.LocalTrackUnpublished, update);
    return () => {
      room.off(RoomEvent.LocalTrackPublished, update);
      room.off(RoomEvent.LocalTrackUnpublished, update);
    };
  }, [room, read]);

  return track;
}

/**
 * Runs the live screen share's controller (hint, resolution, bitrate cap and
 * layers) for as long as the share and "Optimize for" last.
 */
function StreamSettingsSync() {
  const contentHint = useStreamSettingsStore((s) => s.contentHint);
  const track = useLocalScreenShareTrack();
  const room = useRoomContext();

  // How long the call has run matters to a share's first seconds.
  const connectedAt = useRef<number | null>(null);
  useEffect(() => {
    const note = () => {
      connectedAt.current = performance.now();
    };
    if (room.state === 'connected') note();
    room.on(RoomEvent.Connected, note);
    return () => {
      room.off(RoomEvent.Connected, note);
    };
  }, [room]);

  // A new share starts a new log.
  useEffect(() => {
    if (!track) return;
    const since = connectedAt.current;
    useScreenShareModeStore
      .getState()
      .clearLog(
        since === null ? null : Math.round((performance.now() - since) / 1000),
      );
  }, [track]);

  useEffect(() => {
    if (!track) {
      useScreenShareModeStore.getState().setEffective(null, false);
      return;
    }
    const { preset, simulcast } = publishedShare(
      track,
      useStreamSettingsStore.getState(),
    );
    return controlScreenShare(track, { mode: contentHint, preset, simulcast });
  }, [track, contentHint]);

  return null;
}

/**
 * Wraps shell content so the LiveKit Room context is available to all descendants
 * (including VoicePanel). The WebRTC connection is controlled by the `connect` prop —
 * when idle, LiveKitRoom provides context but doesn't connect.
 */
export function PersistentVoiceConnection({
  children,
}: {
  children: ReactNode;
}) {
  const status = useVoiceStore((s) => s.status);
  const url = useVoiceStore((s) => s.livekitUrl);
  const token = useVoiceStore((s) => s.livekitToken);
  const isActive = status !== 'idle' && !!url && !!token;
  // A rejoined call that was muted or deafened starts with the microphone
  // off; restoreVoiceControls publishes it muted once the room connects.
  const startMuted = useVoiceStore((s) => startsMuted(s.restore));

  useEffect(() => initVoiceRejoin(), []);

  const inputDeviceId = useAudioSettingsStore((s) => s.inputDeviceId);
  const noiseCancellationMode = useAudioSettingsStore(
    (s) => s.noiseCancellationMode,
  );

  // Preload the 1.9MB RNNoise worklet when the gateway connects and GIGA
  // mode is enabled, so the WASM module is already cached when the user
  // joins a voice channel.
  const gatewayStatus = useGatewayStore((s) => s.status);
  useEffect(() => {
    if (gatewayStatus === 'connected' && noiseCancellationMode === 'giga') {
      preloadRnnoiseWorklet();
    }
  }, [gatewayStatus, noiseCancellationMode]);

  const echoCancellation = useAudioSettingsStore((s) => s.echoCancellation);
  const autoGainControl = useAudioSettingsStore((s) => s.autoGainControl);

  const audioConstraints = useMemo(
    () =>
      micCaptureOptions({
        inputDeviceId,
        noiseCancellationMode,
        echoCancellation,
        autoGainControl,
      }),
    [inputDeviceId, noiseCancellationMode, echoCancellation, autoGainControl],
  );

  // E2EE worker — created once. LiveKit's Room manages the worker lifecycle
  // through its E2EEManager; we must NOT terminate it manually because React
  // Strict Mode re-runs effects with the same memoized (now-dead) worker.
  const e2eeWorker = useMemo(() => createE2EEWorker(), []);

  const roomOptions = useMemo(
    () => ({
      webAudioMix: true,
      e2ee: {
        keyProvider: e2eeKeyProvider,
        worker: e2eeWorker,
      },
    }),
    [e2eeWorker],
  );

  return (
    <LiveKitRoom
      serverUrl={url ?? undefined}
      token={token ?? undefined}
      audio={startMuted ? false : audioConstraints}
      video={false}
      connect={isActive}
      options={roomOptions}
      onDisconnected={(reason) => {
        // Don't reset state if we're mid-switch (connecting to a new channel).
        // The old room's disconnect event would otherwise nuke the new connection.
        const { status } = useVoiceStore.getState();
        if (!isRejoinConnecting()) playSound(roomDisconnectedSound(status));
        if (status !== 'connecting') {
          useVoiceStore.getState().disconnect();
          onVoiceRoomDisconnected(reason);
        }
      }}
      style={{ display: 'contents' }}
    >
      {children}
      {isActive && (
        <>
          <RoomAudioRenderer />
          <VoiceEventHandler />
          <AudioSettingsSync />
          <StreamSettingsSync />
        </>
      )}
    </LiveKitRoom>
  );
}
