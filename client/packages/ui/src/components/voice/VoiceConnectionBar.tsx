import { useChannelStore, useServerStore, useVoiceStore } from '@meza/core';
import {
  LockKeyIcon,
  MonitorArrowUpIcon,
  MonitorIcon,
  PhoneSlashIcon,
  UserSoundIcon,
  XIcon,
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { useScreenShareToggle } from '../../hooks/useScreenShareToggle.ts';
import {
  useVoiceConnection,
  voiceDisconnect,
} from '../../hooks/useVoiceConnection.ts';
import {
  forgetVoiceRejoin,
  useVoiceRejoinStore,
} from '../../hooks/voiceRejoin.ts';
import { useShareButtonTitle } from '../../stores/screenShareMode.ts';
import { useTilingStore } from '../../stores/tiling.ts';
import { BAR_BUTTON, BAR_ICON_SIZE } from '../shared/barButton.ts';
import { CornerBadge } from '../shell/sidebarPrimitives.tsx';
import { ScreenPickerDialog } from './ScreenPickerDialog.tsx';
import { SoundboardButton } from './SoundboardButton.tsx';

/**
 * The voice bar's frame, shared by desktop and mobile. Its insets put the
 * status tile over the footer's avatar and the buttons over the footer's
 * mic and settings buttons: the footer's margin (6px, 12px on desktop to
 * match the server rail's tiles), then its 1px border, 6px padding and
 * (left only) the profile button's 6px.
 */
const VOICE_BAR =
  'flex flex-shrink-0 items-center gap-1 mx-1.5 md:mx-3 pl-[13px] pr-[7px] h-bar max-md:h-bar-touch';

/** Icon button in the voice bar: a footer BAR_BUTTON on the sidebar's ground. */
export const VOICE_BAR_BUTTON = `${BAR_BUTTON} text-text-muted hover:bg-bg-surface hover:text-text`;

/** Hang up, red wherever it appears. */
const DISCONNECT_BUTTON = `${BAR_BUTTON} text-error hover:bg-error/10`;

/**
 * The bar itself, desktop and mobile: shown only while in a call, the status
 * block first, then the platform's controls. While the app puts back a call
 * it lost, it says so instead, with a button to stop it.
 */
export function VoiceBar({
  onOpen,
  children,
}: {
  onOpen: () => void;
  children: ReactNode;
}) {
  const status = useVoiceStore((s) => s.status);
  const channelId = useVoiceStore((s) => s.channelId);
  const channelName = useVoiceStore((s) => s.channelName);
  const rejoining = useVoiceRejoinStore((s) => s.pending);
  if (status === 'connected' || status === 'reconnecting') {
    return (
      <div className={VOICE_BAR}>
        <VoiceBarStatus
          channelId={channelId}
          channelName={channelName}
          state={status}
          onOpen={onOpen}
        />
        {children}
      </div>
    );
  }
  if (!rejoining) return null;
  return (
    <div className={VOICE_BAR}>
      <VoiceBarStatus
        channelId={rejoining.channelId}
        channelName={rejoining.channelName}
        state="rejoining"
      />
      <button
        type="button"
        onClick={() => {
          // A join already on its way is hung up; otherwise just stop.
          if (useVoiceStore.getState().status === 'idle') forgetVoiceRejoin();
          else voiceDisconnect();
        }}
        className={VOICE_BAR_BUTTON}
        aria-label="Cancel rejoining"
        title="Cancel"
      >
        <XIcon size={BAR_ICON_SIZE} weight="bold" aria-hidden="true" />
      </button>
    </div>
  );
}

const STATUS_LABEL = {
  connected: 'Voice Connected',
  reconnecting: 'Reconnecting…',
  rejoining: 'Rejoining…',
};

/**
 * Status tile, "Voice Connected" (or "Reconnecting…", "Rejoining…") and the
 * channel. Clicking it opens the call.
 */
function VoiceBarStatus({
  channelId,
  channelName,
  state,
  onOpen,
}: {
  channelId: string | null;
  channelName: string | null;
  state: keyof typeof STATUS_LABEL;
  onOpen?: () => void;
}) {
  const serverId = useChannelStore((s) =>
    channelId ? s.channelToServer[channelId] : undefined,
  );
  const serverName = useServerStore((s) =>
    serverId ? s.servers[serverId]?.name : undefined,
  );
  const connected = state === 'connected';
  const name = channelName || 'Voice Channel';

  return (
    <button
      type="button"
      className="group/status flex h-full min-w-0 flex-1 items-center gap-2 text-left"
      title={serverName ? `${name} / ${serverName}` : name}
      onClick={onOpen}
      disabled={!onOpen}
    >
      <span
        className={`relative flex size-7 shrink-0 items-center justify-center rounded-sm ${
          connected
            ? 'bg-success/10 text-success'
            : 'bg-warning/10 text-warning animate-pulse'
        }`}
      >
        <UserSoundIcon size={16} aria-hidden="true" />
        {connected && (
          // The same corner badge a private channel wears, on the bar's ground.
          <CornerBadge
            icon={LockKeyIcon}
            label="End-to-end encrypted"
            className="bg-bg-overlay"
          />
        )}
      </span>
      <span className="flex min-w-0 flex-col">
        <span
          className={`truncate text-xs font-medium ${
            connected ? 'text-success' : 'text-warning'
          }`}
        >
          {STATUS_LABEL[state]}
        </span>
        <span className="truncate text-xs text-text transition-colors group-enabled/status:group-hover/status:text-accent">
          {name}
          {serverName ? (
            <span className="text-text-muted"> / {serverName}</span>
          ) : null}
        </span>
      </span>
    </button>
  );
}

/**
 * Compact bar shown in the sidebar when connected to a voice channel.
 * Provides disconnect and click-to-navigate to the voice pane.
 */
export function VoiceConnectionBar() {
  return (
    <VoiceBar
      onOpen={() => {
        const { channelId } = useVoiceStore.getState();
        if (!channelId) return;
        const { focusedPaneId, setPaneContent } = useTilingStore.getState();
        setPaneContent(focusedPaneId, { type: 'voice', channelId });
      }}
    >
      {/* Controls rendered inside LiveKit context */}
      <VoiceBarControls />
    </VoiceBar>
  );
}

/** Inner controls that depend on the LiveKit room context. */
function VoiceBarControls() {
  const { disconnect } = useVoiceConnection();
  const status = useVoiceStore((s) => s.status);

  if (status !== 'connected') {
    return <DisconnectButton onClick={disconnect} />;
  }

  return <VoiceBarConnectedControls onDisconnect={disconnect} />;
}

function VoiceBarConnectedControls({
  onDisconnect,
}: {
  onDisconnect: () => void;
}) {
  const canScreenShare = useVoiceStore((s) => s.canScreenShare);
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
    isSharing ? 'Stop sharing screen' : 'Share screen',
  );
  const showScreenShare =
    canScreenShare &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function';

  return (
    <div className="flex items-center gap-1">
      <SoundboardButton className={VOICE_BAR_BUTTON} iconSize={BAR_ICON_SIZE} />
      {/* Screen share toggle */}
      {showScreenShare && (
        <>
          <button
            type="button"
            onClick={toggle}
            className={
              isSharing
                ? `${BAR_BUTTON} bg-success/10 text-success hover:bg-success/15`
                : VOICE_BAR_BUTTON
            }
            aria-label={isSharing ? 'Stop sharing screen' : 'Share screen'}
            aria-pressed={isSharing}
            title={shareTitle}
          >
            {isSharing ? (
              <MonitorIcon size={BAR_ICON_SIZE} aria-hidden="true" />
            ) : (
              <MonitorArrowUpIcon size={BAR_ICON_SIZE} aria-hidden="true" />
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
      )}

      <DisconnectButton onClick={onDisconnect} />
    </div>
  );
}

export function DisconnectButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={DISCONNECT_BUTTON}
      aria-label="Disconnect"
      title="Disconnect"
    >
      <PhoneSlashIcon size={BAR_ICON_SIZE} aria-hidden="true" />
    </button>
  );
}
