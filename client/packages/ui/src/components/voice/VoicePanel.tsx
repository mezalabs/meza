import type { TrackReference } from '@livekit/components-react';
import {
  useIsEncrypted,
  useIsSpeaking,
  useLocalParticipant,
  useParticipants,
  useTracks,
  VideoTrack,
} from '@livekit/components-react';
import {
  getProfile,
  paneCount,
  soundManager,
  useAudioSettingsStore,
  useChannelStore,
  useLayoutPreferencesStore,
  useNotificationSettingsStore,
  useUsersStore,
  useVoiceParticipantsStore,
  useVoiceStore,
} from '@meza/core';
import {
  CaretDownIcon,
  CaretUpIcon,
  EarIcon,
  EarSlashIcon,
  EyeSlashIcon,
  LockKey,
  MicrophoneIcon,
  MicrophoneSlashIcon,
  MonitorArrowUpIcon,
  MonitorIcon,
  PhoneSlashIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  SquareSplitHorizontalIcon,
} from '@phosphor-icons/react';
import type { Participant } from 'livekit-client';
import { RoomEvent, Track } from 'livekit-client';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import {
  resolveDisplayName,
  useDisplayName,
} from '../../hooks/useDisplayName.ts';
import { useLocalSpeaking } from '../../hooks/useLocalSpeaking.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { useScreenShareToggle } from '../../hooks/useScreenShareToggle.ts';
import { useVoiceConnection } from '../../hooks/useVoiceConnection.ts';
import { ObjectMenu } from '../../menus/ObjectMenu.tsx';
import { useShareButtonTitle } from '../../stores/screenShareMode.ts';
import {
  MAX_PANES,
  showChannelPane,
  useSimpleMode,
  useTilingStore,
} from '../../stores/tiling.ts';
import { toggleDeafen, toggleMute } from '../../utils/voiceControls.ts';
import { ChannelView } from '../chat/ChannelView.tsx';
import { UserMenu } from '../chat/UserMenu.tsx';
import { ProfilePopoverCard } from '../profile/ProfilePopoverCard.tsx';
import { Avatar } from '../shared/Avatar.tsx';
import { PresenceDot } from '../shared/PresenceDot.tsx';
import { ScreenPickerDialog } from './ScreenPickerDialog.tsx';
import { SoundboardPanel } from './SoundboardPanel.tsx';
import { voiceLayout } from './voiceLayout.ts';

/* ——— Main component ——— */

interface VoicePanelProps {
  channelId: string;
  /** The tiling pane showing this panel; mobile has none. */
  paneId?: string;
}

export function VoicePanel({ channelId, paneId }: VoicePanelProps) {
  const voiceStatus = useVoiceStore((s) => s.status);
  const voiceChannelId = useVoiceStore((s) => s.channelId);
  const error = useVoiceStore((s) => s.error);
  const isConnectedHere =
    voiceStatus === 'connected' && voiceChannelId === channelId;
  const isConnectedElsewhere =
    voiceStatus === 'connected' && voiceChannelId !== channelId;
  const isConnecting = voiceStatus === 'connecting';

  // Resolve channel name, serverId, and companion text channel from store
  const channelsByServer = useChannelStore((s) => s.byServer);
  const { channelName, serverId, voiceTextChannelId } = (() => {
    for (const [sId, channels] of Object.entries(channelsByServer)) {
      const match = channels.find((c) => c.id === channelId);
      if (match)
        return {
          channelName: match.name,
          serverId: sId,
          voiceTextChannelId: match.voiceTextChannelId,
        };
    }
    return {
      channelName: channelId,
      serverId: undefined,
      voiceTextChannelId: undefined,
    };
  })();

  const simpleMode = useSimpleMode();
  const lobbyCollapsed = useLayoutPreferencesStore(
    (s) => s.voiceLobbyCollapsed,
  );
  const panes = useTilingStore((s) => s.panes);
  const openPanes = useTilingStore((s) => paneCount(s.root));
  const { chatId, collapsed, canSplit } = voiceLayout({
    voiceTextChannelId,
    panes,
    paneCount: openPanes,
    maxPanes: MAX_PANES,
    simpleMode,
    lobbyCollapsed,
  });

  const showBadge = isConnectedHere || isConnecting;
  const errorBox = error && (
    <div className="rounded-md bg-error/10 px-3 py-2 text-sm text-error">
      {error}
    </div>
  );
  const lobbyActions = chatId && (
    <div className="flex shrink-0 items-center gap-0.5">
      {canSplit && (
        <button
          type="button"
          // Split beside this pane, even when focus came by keyboard
          onClick={() => showChannelPane(chatId, paneId)}
          className={ICON_BUTTON}
          title="Open chat in split view"
          aria-label="Open chat in split view"
        >
          <SquareSplitHorizontalIcon
            size={16}
            weight="regular"
            aria-hidden="true"
          />
        </button>
      )}
      <button
        type="button"
        onClick={() =>
          useLayoutPreferencesStore
            .getState()
            .setVoiceLobbyCollapsed(!collapsed)
        }
        className={ICON_BUTTON}
        title={collapsed ? 'Show voice lobby' : 'Hide voice lobby'}
        aria-label={collapsed ? 'Show voice lobby' : 'Hide voice lobby'}
        aria-expanded={!collapsed}
      >
        {collapsed ? (
          <CaretDownIcon size={16} weight="regular" aria-hidden="true" />
        ) : (
          <CaretUpIcon size={16} weight="regular" aria-hidden="true" />
        )}
      </button>
    </div>
  );

  return (
    <div
      // Size container, so the share thumbnails can cap their height in cqh
      className="flex h-full flex-col bg-bg-base [container-type:size]"
    >
      {collapsed ? (
        /* Compact strip: who's here and the call controls */
        <div className="flex shrink-0 flex-col gap-2 px-3 py-2">
          <div className="flex items-center gap-2">
            {isConnectedHere ? (
              <CompactConnectedStrip serverId={serverId} />
            ) : (
              <CompactDisconnectedStrip
                channelId={channelId}
                channelName={channelName}
                isConnecting={isConnecting}
                isConnectedElsewhere={isConnectedElsewhere}
              />
            )}
            {lobbyActions}
          </div>
          {errorBox}
        </div>
      ) : (
        /* Voice lobby: above the chat it takes what it needs, up to 60% of
           the panel, scrolling past that; with no chat below, the whole
           panel. The call controls stay pinned below the scrolling part. */
        <div
          className={`flex min-h-0 flex-col ${chatId ? 'max-h-[60%] [--share-max-h:28cqh]' : 'flex-1 [--share-max-h:45cqh]'}`}
        >
          {/* Badge centred, lobby actions on the right, in one row */}
          {(showBadge || lobbyActions) && (
            <div className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center px-2 pt-2">
              <span className="col-start-2">
                {showBadge && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      isConnectedHere
                        ? 'bg-success/20 text-success'
                        : 'bg-warning/20 text-warning'
                    }`}
                  >
                    {isConnectedHere && (
                      <LockKey size={12} weight="fill" aria-hidden="true" />
                    )}
                    {isConnectedHere ? 'Encrypted' : 'Connecting...'}
                  </span>
                )}
              </span>
              <span className="justify-self-end">{lobbyActions}</span>
            </div>
          )}
          {/* safe center: top-aligned where unsupported (Safari < 17.6) */}
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-4 overflow-y-auto p-4">
            {errorBox}

            {isConnectedHere ? (
              <ConnectedView channelId={channelId} serverId={serverId} />
            ) : (
              <DisconnectedView
                channelId={channelId}
                channelName={channelName}
                isConnecting={isConnecting}
                isConnectedElsewhere={isConnectedElsewhere}
              />
            )}
          </div>
          {isConnectedHere && (
            <div className="flex shrink-0 justify-center px-4 pt-1 pb-4">
              <VoiceControls />
            </div>
          )}
        </div>
      )}

      {/* Companion text chat */}
      {chatId && (
        <div className="flex min-h-0 flex-1 flex-col border-t border-border">
          <ChannelView channelId={chatId} serverId={serverId} />
        </div>
      )}
    </div>
  );
}

const ICON_BUTTON =
  'rounded-md p-1.5 text-text-subtle transition-colors hover:bg-bg-surface hover:text-text';

/** Most avatars the compact strip shows before summarising the rest. */
const COMPACT_AVATAR_LIMIT = 6;

function CompactConnectedStrip({ serverId }: { serverId?: string }) {
  const { localParticipant } = useLocalParticipant();
  const localSpeaking = useLocalSpeaking();
  const participants = useParticipants({
    updateOnlyOn: [
      RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected,
      RoomEvent.TrackPublished,
      RoomEvent.TrackUnpublished,
    ],
  });
  useFetchMissingProfiles(participants);
  const shown = participants.slice(0, COMPACT_AVATAR_LIMIT);
  const hidden = participants.length - shown.length;

  return (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden py-1 pl-0.5">
        <span className="sr-only">{participants.length} in voice:</span>
        {shown.map((p) => (
          <CompactParticipant
            key={p.identity}
            participant={p}
            isLocal={p.identity === localParticipant.identity}
            localSpeaking={localSpeaking}
            serverId={serverId}
          />
        ))}
        {hidden > 0 && (
          <span className="shrink-0 pl-0.5 text-xs text-text-muted">
            +{hidden}
          </span>
        )}
      </div>
      {/* The lobby's controls, shrunk from here so they need no size prop */}
      <VoiceControls className="shrink-0 [&_button]:px-2.5 [&_button]:py-1.5 [&_svg]:size-4" />
    </>
  );
}

function CompactParticipant({
  participant,
  isLocal,
  localSpeaking,
  serverId,
}: {
  participant: Participant;
  isLocal: boolean;
  localSpeaking: boolean;
  serverId?: string;
}) {
  const livekitSpeaking = useIsSpeaking(participant);
  const isSpeaking = isLocal ? localSpeaking : livekitSpeaking;
  const userId = participant.identity;
  const displayName = useDisplayName(userId, serverId);
  const avatarUrl = useUsersStore((s) => s.profiles[userId]?.avatarUrl);
  const isSharing = participant.isScreenShareEnabled;
  const ownHidden = useLayoutPreferencesStore(
    (s) => isLocal && s.hideOwnScreenShare,
  );
  const label = `${displayName}${isLocal ? ' (you)' : ''}${isSharing ? ', sharing screen' : ''}${isSharing && ownHidden ? ' (hidden from your view)' : ''}`;

  return (
    <ProfilePopoverCard userId={userId} serverId={serverId}>
      <button
        type="button"
        className="relative shrink-0 cursor-pointer"
        title={label}
        aria-label={label}
      >
        <div
          className={`rounded-full transition-shadow ${
            isSpeaking
              ? 'ring-2 ring-success shadow-[0_0_6px_rgba(0,196,118,0.4)]'
              : ''
          }`}
        >
          <Avatar avatarUrl={avatarUrl} displayName={displayName} size="md" />
        </div>
        {isSharing && (
          <span className="absolute -right-0.5 -bottom-0.5 rounded-full bg-bg-base p-px text-success">
            <MonitorIcon size={10} aria-hidden="true" />
          </span>
        )}
      </button>
    </ProfilePopoverCard>
  );
}

function CompactDisconnectedStrip({
  channelId,
  channelName,
  isConnecting,
  isConnectedElsewhere,
}: {
  channelId: string;
  channelName: string;
  isConnecting: boolean;
  isConnectedElsewhere: boolean;
}) {
  const { connect } = useVoiceConnection();
  const count = useVoiceParticipantsStore(
    (s) => s.byChannel[channelId]?.length ?? 0,
  );

  return (
    <>
      <SpeakerHighIcon
        size={16}
        className="shrink-0 text-text-subtle"
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1 truncate text-sm text-text-muted">
        {isConnecting
          ? 'Connecting...'
          : count > 0
            ? `${count} in voice`
            : 'No one in voice'}
      </span>
      <button
        type="button"
        disabled={isConnecting}
        onClick={() => connect(channelId, channelName)}
        className="shrink-0 rounded-md bg-accent px-3 py-1 text-xs font-medium text-black transition-colors hover:bg-accent-hover disabled:opacity-50"
      >
        {isConnectedElsewhere ? 'Switch Channel' : 'Join Voice'}
      </button>
    </>
  );
}

function DisconnectedView({
  channelId,
  channelName,
  isConnecting,
  isConnectedElsewhere,
}: {
  channelId: string;
  channelName: string;
  isConnecting: boolean;
  isConnectedElsewhere: boolean;
}) {
  const { connect } = useVoiceConnection();

  return (
    <>
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-bg-surface">
        <SpeakerHighIcon
          size={24}
          className="text-text-subtle"
          aria-hidden="true"
        />
      </div>
      <p className="text-sm text-text-muted">
        {isConnectedElsewhere
          ? 'You are connected to another voice channel.'
          : 'No one is here yet. Join to start talking.'}
      </p>
      <button
        type="button"
        disabled={isConnecting}
        onClick={() => connect(channelId, channelName)}
        className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-black transition-colors hover:bg-accent-hover disabled:opacity-50"
      >
        {isConnecting
          ? 'Connecting...'
          : isConnectedElsewhere
            ? 'Switch Channel'
            : 'Join Voice'}
      </button>
    </>
  );
}

/** Fetch the profiles of participants we don't have yet, for their avatars. */
function useFetchMissingProfiles(participants: Participant[]) {
  // Stable key for profile-fetch effect (primitive string, safe as dep)
  const participantIdKey = participants.map((p) => p.identity).join(',');
  const inflightProfiles = useRef(new Set<string>());

  // Fetch missing user profiles for avatars
  useEffect(() => {
    const profiles = useUsersStore.getState().profiles;
    for (const userId of participantIdKey.split(',')) {
      if (
        userId &&
        !profiles[userId] &&
        !inflightProfiles.current.has(userId)
      ) {
        inflightProfiles.current.add(userId);
        getProfile(userId)
          .catch((err) => {
            console.warn(
              `[VoicePanel] Failed to fetch profile for ${userId}:`,
              err,
            );
          })
          .finally(() => inflightProfiles.current.delete(userId));
      }
    }
  }, [participantIdKey]);
}

function ConnectedView({
  channelId,
  serverId,
}: {
  channelId: string;
  serverId?: string;
}) {
  const { localParticipant } = useLocalParticipant();
  const localSpeaking = useLocalSpeaking();
  const participants = useParticipants({
    updateOnlyOn: [
      RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
      RoomEvent.TrackPublished,
      RoomEvent.TrackUnpublished,
    ],
  });

  useFetchMissingProfiles(participants);

  return (
    <div className="flex w-full max-w-md flex-col gap-2">
      {/* Screen share thumbnails */}
      <ScreenShareGrid channelId={channelId} />

      {/* Participant list */}
      <div className="flex flex-col gap-1">
        {participants.map((p) => (
          <ParticipantRow
            key={p.identity}
            participant={p}
            isLocal={p.identity === localParticipant.identity}
            localSpeaking={localSpeaking}
            serverId={serverId}
            channelId={channelId}
          />
        ))}
      </div>

      {/* Soundboard */}
      <SoundboardPanel serverId={serverId} />
    </div>
  );
}

function ParticipantRow({
  participant,
  isLocal,
  localSpeaking,
  serverId,
  channelId,
}: {
  participant: Participant;
  isLocal: boolean;
  localSpeaking: boolean;
  serverId?: string;
  channelId: string;
}) {
  const livekitSpeaking = useIsSpeaking(participant);
  const isSpeaking = isLocal ? localSpeaking : livekitSpeaking;
  const isMuted = !participant.isMicrophoneEnabled;
  const isScreenSharing = participant.isScreenShareEnabled;
  const [showVolume, setShowVolume] = useState(false);
  const userId = participant.identity;
  const isDeafened = useVoiceParticipantsStore(
    (s) =>
      s.byChannel[channelId]?.some(
        (p) => p.userId === userId && p.isDeafened,
      ) ?? false,
  );
  // From LiveKit, like the row itself. It reports peers already in the room
  // as soon as we connect, before any store row could exist for them.
  const isEncrypted = useIsEncrypted(participant);
  const displayName = useDisplayName(userId, serverId);
  const avatarUrl = useUsersStore((s) => s.profiles[userId]?.avatarUrl);
  const perUserVolume = useAudioSettingsStore(
    (s) => s.perUserVolumes[userId] ?? 1.0,
  );
  const mutedForMe = useAudioSettingsStore((s) => !!s.locallyMuted[userId]);

  return (
    <div>
      <ObjectMenu
        body={UserMenu}
        props={{
          userId,
          serverId,
          voice: { channelId, streaming: isScreenSharing },
        }}
      >
        <div
          className={`flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors ${
            isSpeaking ? 'bg-bg-surface' : ''
          }`}
        >
          {/* Avatar with speaking ring + presence dot */}
          <ProfilePopoverCard userId={userId} serverId={serverId}>
            <button type="button" className="relative cursor-pointer">
              <div
                className={`rounded-full transition-shadow ${
                  isSpeaking
                    ? 'ring-[2.5px] ring-success shadow-[0_0_6px_rgba(0,196,118,0.4)]'
                    : ''
                }`}
              >
                <Avatar
                  avatarUrl={avatarUrl}
                  displayName={displayName}
                  size="lg"
                />
              </div>
              <PresenceDot
                userId={userId}
                size="sm"
                className="absolute -bottom-0.5 -right-0.5 ring-2 ring-bg-base"
              />
            </button>
          </ProfilePopoverCard>

          {/* Name */}
          <span
            className={`flex-1 truncate text-sm ${isMuted || isDeafened ? 'text-text-muted' : 'text-text'}`}
          >
            {displayName}
            {isLocal && <span className="ml-1 text-text-subtle">(you)</span>}
          </span>

          {/* Encryption indicator */}
          {isEncrypted && (
            <span className="text-success" title="End-to-end encrypted">
              <LockKey size={12} weight="fill" aria-hidden="true" />
            </span>
          )}

          {/* Screen share indicator */}
          {isScreenSharing && (
            <span className="text-success" title="Sharing screen">
              <MonitorIcon size={14} aria-hidden="true" />
            </span>
          )}

          {/* Deafened indicator (implies muted, so hide mute icon) */}
          {isDeafened ? (
            <span title="Deafened">
              <EarSlashIcon
                size={14}
                className="text-error"
                aria-hidden="true"
              />
            </span>
          ) : (
            isMuted && (
              <span title="Muted">
                <MicrophoneSlashIcon
                  size={14}
                  className="text-text-subtle"
                  aria-hidden="true"
                />
              </span>
            )
          )}

          {mutedForMe && (
            <span title="Muted for you">
              <SpeakerSlashIcon
                size={14}
                className="text-text-subtle"
                aria-hidden="true"
              />
            </span>
          )}

          {/* Per-user volume button (remote participants only) */}
          {!isLocal && (
            <button
              type="button"
              onClick={() => setShowVolume(!showVolume)}
              className="rounded-sm p-0.5 text-text-subtle hover:text-text transition-colors"
              title="Adjust volume"
            >
              <SpeakerHighIcon size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </ObjectMenu>

      {/* Per-user volume slider */}
      {showVolume && !isLocal && (
        <div className="ml-10 flex items-center gap-2 rounded-md bg-bg-surface px-2 py-1">
          <SpeakerHighIcon
            size={12}
            className="text-text-subtle"
            aria-hidden="true"
          />
          <input
            type="range"
            min={0}
            max={200}
            step={1}
            value={Math.round(perUserVolume * 100)}
            onChange={(e) =>
              // PersistentVoiceConnection applies it to the participant.
              useAudioSettingsStore
                .getState()
                .setPerUserVolume(userId, Number(e.target.value) / 100)
            }
            className="flex-1 accent-accent [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-accent"
            aria-label={`Volume for ${displayName}`}
            aria-valuemin={0}
            aria-valuemax={200}
            aria-valuenow={Math.round(perUserVolume * 100)}
          />
          <span className="w-10 text-right text-xs tabular-nums text-text-muted">
            {Math.round(perUserVolume * 100)}%
          </span>
        </div>
      )}
    </div>
  );
}

function VoiceControls({ className = '' }: { className?: string }) {
  const canScreenShare = useVoiceStore((s) => s.canScreenShare);
  return (
    <div
      className={`inline-flex items-center rounded-lg bg-bg-surface overflow-hidden divide-x divide-border/50 ${className}`}
    >
      <MuteButton />
      <DeafenButton />
      <ScreenShareButton canScreenShare={canScreenShare} />
      <DisconnectButton />
    </div>
  );
}

function MuteButton() {
  const { localParticipant } = useLocalParticipant();
  const isMicEnabled = localParticipant.isMicrophoneEnabled;

  return (
    <button
      type="button"
      onClick={() => {
        const newEnabled = toggleMute();
        if (newEnabled !== null) {
          const { soundEnabled, enabledSounds } =
            useNotificationSettingsStore.getState();
          const type = newEnabled ? 'unmute' : 'mute';
          if (soundEnabled && enabledSounds[type]) soundManager.play(type);
        }
      }}
      className={`px-4 py-3 transition-colors hover:bg-bg-elevated ${
        isMicEnabled ? 'text-text-muted' : 'text-text'
      }`}
      title={isMicEnabled ? 'Mute' : 'Unmute'}
    >
      {isMicEnabled ? (
        <MicrophoneIcon size={22} aria-hidden="true" />
      ) : (
        <MicrophoneSlashIcon size={22} aria-hidden="true" />
      )}
    </button>
  );
}

function DeafenButton() {
  const isDeafened = useVoiceStore((s) => s.isDeafened);

  return (
    <button
      type="button"
      onClick={() => {
        const newDeafened = toggleDeafen();
        if (newDeafened !== null) {
          const { soundEnabled, enabledSounds } =
            useNotificationSettingsStore.getState();
          const type = newDeafened ? 'mute' : 'unmute';
          if (soundEnabled && enabledSounds[type]) soundManager.play(type);
        }
      }}
      className={`px-4 py-3 transition-colors hover:bg-bg-elevated ${
        isDeafened ? 'text-error' : 'text-text-muted'
      }`}
      title={isDeafened ? 'Undeafen' : 'Deafen'}
    >
      {isDeafened ? (
        <EarSlashIcon size={22} aria-hidden="true" />
      ) : (
        <EarIcon size={22} aria-hidden="true" />
      )}
    </button>
  );
}

function DisconnectButton() {
  const { disconnect } = useVoiceConnection();

  return (
    <button
      type="button"
      onClick={disconnect}
      className="px-4 py-3 text-error transition-colors hover:bg-error/10"
      title="Disconnect"
    >
      <PhoneSlashIcon size={22} aria-hidden="true" />
    </button>
  );
}

function ScreenShareButton({ canScreenShare }: { canScreenShare: boolean }) {
  const isMobile = useMobile();
  const {
    toggle,
    isSharing,
    pickerOpen,
    sources,
    selectedSourceId,
    setSelectedSourceId,
    confirmShare,
    cancelPicker,
    pickerError,
    retryGetSources,
  } = useScreenShareToggle(canScreenShare);
  const shareTitle = useShareButtonTitle(
    isSharing,
    isSharing ? 'Stop sharing' : 'Share screen',
  );

  // Hide on mobile or if getDisplayMedia is not available.
  if (
    isMobile ||
    typeof navigator.mediaDevices?.getDisplayMedia !== 'function'
  ) {
    return null;
  }

  if (!canScreenShare) {
    return (
      <button
        type="button"
        disabled
        className="px-4 py-3 text-text-muted/40 cursor-not-allowed"
        title="You don't have permission to share your screen in this channel"
      >
        <MonitorArrowUpIcon size={22} aria-hidden="true" />
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={toggle}
        className={`px-4 py-3 transition-colors hover:bg-bg-elevated ${
          isSharing ? 'text-success' : 'text-text-muted'
        }`}
        title={shareTitle}
      >
        {isSharing ? (
          <MonitorIcon size={22} aria-hidden="true" />
        ) : (
          <MonitorArrowUpIcon size={22} aria-hidden="true" />
        )}
      </button>
      <ScreenPickerDialog
        open={pickerOpen}
        onOpenChange={(open) => {
          if (!open) cancelPicker();
        }}
        sources={sources}
        selectedSourceId={selectedSourceId}
        onSelectSource={setSelectedSourceId}
        onShare={confirmShare}
        onCancel={cancelPicker}
        error={pickerError}
        onRetry={retryGetSources}
      />
    </>
  );
}

function ScreenShareGrid({ channelId }: { channelId: string }) {
  const allTracks = useTracks([Track.Source.ScreenShare]);
  const hideOwn = useLayoutPreferencesStore((s) => s.hideOwnScreenShare);
  const setHideOwn = useLayoutPreferencesStore((s) => s.setHideOwnScreenShare);
  const hiddenRemote = useVoiceStore((s) => s.hiddenScreenShares);
  const setRemoteHidden = useVoiceStore((s) => s.setScreenShareHidden);
  const [focusSid, setFocusSid] = useState<string | null>(null);

  const tracks = allTracks.filter(
    (t): t is TrackReference => t.publication !== undefined,
  );
  if (tracks.length === 0) return null;

  // Your own share is a standing preference; anyone else's lasts for that
  // share (by track SID), so a restarted share starts visible.
  const isHidden = ({ participant: p, publication }: TrackReference) =>
    p.isLocal ? hideOwn : hiddenRemote.includes(publication.trackSid);
  const setHidden = (t: TrackReference, hide: boolean) => {
    // Hiding swaps the thumbnail for a chip (and Show swaps back), so move
    // focus to the control that replaces the one just pressed.
    setFocusSid(t.publication.trackSid);
    if (t.participant.isLocal) setHideOwn(hide);
    else setRemoteHidden(t.publication.trackSid, hide);
  };
  const visible = tracks.filter((t) => !isHidden(t));
  const hidden = tracks.filter(isHidden);

  const handlePopOut = (trackRef: TrackReference) => {
    const state = useTilingStore.getState();
    const { panes, focusedPaneId, splitFocused, setPaneContent, focusPane } =
      state;
    const identity = trackRef.participant.identity;
    const name = resolveDisplayName(identity);

    // Dedup: if a pane already shows this participant's screen share, focus it
    const existingPaneId = Object.entries(panes).find(
      ([, content]) =>
        content.type === 'screenShare' &&
        content.participantIdentity === identity,
    )?.[0];

    if (existingPaneId) {
      focusPane(existingPaneId);
      return;
    }

    const newContent = {
      type: 'screenShare' as const,
      channelId,
      participantIdentity: identity,
      participantName: name,
    };

    // If at max panes, replace the focused pane instead of splitting
    if (paneCount(state.root) >= MAX_PANES) {
      setPaneContent(focusedPaneId, newContent);
      return;
    }

    splitFocused('horizontal', newContent);
  };

  return (
    <div className="flex flex-col gap-2 p-2">
      {visible.length > 0 && (
        <div
          className={`grid gap-2 ${visible.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}
          // Each 16:9 thumbnail is as wide as its rows fit in the lobby's
          // --share-max-h, so the shares together never pass that height.
          style={
            {
              '--share-max-w': `calc(var(--share-max-h) / ${Math.ceil(visible.length / 2)} * 16 / 9)`,
            } as CSSProperties
          }
        >
          {visible.map((trackRef) => (
            <ScreenShareThumbnail
              key={trackRef.participant.identity}
              trackRef={trackRef}
              focusHide={focusSid === trackRef.publication.trackSid}
              onPopOut={() => handlePopOut(trackRef)}
              onHide={() => setHidden(trackRef, true)}
            />
          ))}
        </div>
      )}
      {hidden.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {hidden.map((trackRef) => (
            <HiddenScreenShareChip
              key={trackRef.participant.identity}
              trackRef={trackRef}
              focusShow={focusSid === trackRef.publication.trackSid}
              onShow={() => setHidden(trackRef, false)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ScreenShareThumbnail({
  trackRef,
  focusHide,
  onPopOut,
  onHide,
}: {
  trackRef: TrackReference;
  focusHide: boolean;
  onPopOut: () => void;
  onHide: () => void;
}) {
  const { identity, isLocal } = trackRef.participant;
  const hideRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusHide) hideRef.current?.focus();
  }, [focusHide]);
  const displayName = useDisplayName(identity);
  const hideLabel = isLocal
    ? 'Hide your stream from your view'
    : `Hide ${displayName}'s stream`;

  return (
    <div className="group relative mx-auto w-full max-w-(--share-max-w)">
      {/* biome-ignore lint/a11y/useSemanticElements: div with role=button needed for click-to-pop-out */}
      <div
        className="relative aspect-video overflow-hidden rounded-md bg-black ring-1 ring-border hover:ring-accent transition-all cursor-pointer"
        title={`${isLocal ? 'Your' : `${displayName}'s`} screen — click to pop out`}
        onClick={onPopOut}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') onPopOut();
        }}
        role="button"
        tabIndex={0}
      >
        <VideoTrack
          trackRef={trackRef}
          muted
          className="h-full w-full object-contain"
        />
        <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1.5 py-0.5 text-xs text-white">
          {displayName}
          {isLocal && ' (you)'}
        </span>
      </div>
      <button
        ref={hideRef}
        type="button"
        onClick={onHide}
        className="absolute top-1 right-1 rounded bg-black/70 p-1 text-white transition-opacity hover:bg-black/90 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100"
        title={hideLabel}
        aria-label={hideLabel}
      >
        <EyeSlashIcon size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

function HiddenScreenShareChip({
  trackRef,
  focusShow,
  onShow,
}: {
  trackRef: TrackReference;
  focusShow: boolean;
  onShow: () => void;
}) {
  const { identity, isLocal } = trackRef.participant;
  const showRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusShow) showRef.current?.focus();
  }, [focusShow]);
  const displayName = useDisplayName(identity);
  const label = isLocal ? 'Your stream' : `${displayName}'s stream`;

  return (
    <div className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-bg-surface px-2.5 py-1 text-xs text-text-muted">
      <EyeSlashIcon size={12} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{label} is hidden</span>
      <span aria-hidden="true">·</span>
      <button
        ref={showRef}
        type="button"
        onClick={onShow}
        className="shrink-0 font-medium text-accent hover:underline"
        aria-label={`Show ${isLocal ? 'your stream' : label}`}
      >
        Show
      </button>
    </div>
  );
}
