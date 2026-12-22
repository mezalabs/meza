import {
  getVoiceChannelState,
  loadVoiceRejoin,
  saveVoiceRejoin,
  useAuthStore,
  useGatewayStore,
  useToastStore,
  useVoiceParticipantsStore,
  useVoiceStore,
  VOICE_REJOIN_DEADLINE_MS,
  type VoiceRejoinRecord,
} from '@meza/core';
import { DisconnectReason } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { abandonJoin, joinVoice } from './useVoiceConnection.ts';
import {
  forgetVoiceRejoin,
  initVoiceRejoin,
  onVoiceRoomConnected,
  onVoiceRoomDisconnected,
  useVoiceRejoinStore,
} from './voiceRejoin.ts';

vi.mock('@meza/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@meza/core')>()),
  getVoiceChannelState: vi.fn(),
  isSessionReady: () => true,
  // Classifying server errors is core's, tested there.
  classifyVoiceRejoinError: (err: Error) =>
    err.message === 'gone' ? 'gone' : 'retry',
}));
vi.mock('./useVoiceConnection.ts', () => ({
  joinVoice: vi.fn(),
  abandonJoin: vi.fn(),
}));
vi.mock('../utils/voiceControls.ts', () => ({
  getVoiceRoom: () => ({
    state: 'connected',
    localParticipant: { sid: 'PA_mine' },
  }),
  isLocalMicOn: () => true,
}));

const join = vi.mocked(joinVoice);
const abandon = vi.mocked(abandonJoin);
const toasts = () => useToastStore.getState().toasts.map((t) => t.message);
const channelState = vi.mocked(getVoiceChannelState);

const record = (over: Partial<VoiceRejoinRecord> = {}): VoiceRejoinRecord => ({
  channelId: 'ch1',
  channelName: 'General',
  serverId: 'srv1',
  muted: true,
  deafened: false,
  at: Date.now(),
  ...over,
});

let stop: () => void;
// Past every retry. (Not runAllTimers: the heartbeat repeats for ever.)
const settle = () => vi.advanceTimersByTimeAsync(120_000);

function signIn(id = 'alice') {
  useAuthStore.setState({ user: { id } as never });
}

beforeEach(() => {
  vi.useFakeTimers();
  const items = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => items.set(k, v),
    removeItem: (k: string) => items.delete(k),
  });
  join.mockReset().mockImplementation(async (channelId, channelName) => {
    useVoiceStore.getState().setConnecting(channelId, channelName);
    useVoiceStore.getState().setConnected('wss://lk', 'tok', false, false);
    // The room comes up a moment later.
    setTimeout(onVoiceRoomConnected, 100);
    return true;
  });
  channelState.mockReset().mockResolvedValue({ participants: [] } as never);
  useGatewayStore.setState({ status: 'connected' });
  useVoiceParticipantsStore.getState().clearAll();
  useToastStore.setState({ toasts: [] });
  abandon.mockReset();
  signIn();
});

afterEach(() => {
  stop?.();
  useVoiceStore.getState().disconnect();
  useAuthStore.setState({ user: null });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('after a restart', () => {
  it('rejoins a fresh call with its microphone and deafen', async () => {
    saveVoiceRejoin('alice', record({ muted: true, deafened: true }));
    stop = initVoiceRejoin();
    expect(useVoiceRejoinStore.getState().pending?.channelName).toBe('General');
    await settle();
    expect(join).toHaveBeenCalledWith('ch1', 'General', {
      muted: true,
      deafened: true,
    });
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
  });

  it('leaves a stale call alone', async () => {
    saveVoiceRejoin('alice', record({ at: Date.now() - 11 * 60_000 }));
    stop = initVoiceRejoin();
    await settle();
    expect(join).not.toHaveBeenCalled();
  });

  it('only rejoins for the account that was in the call', async () => {
    saveVoiceRejoin('bob', record());
    stop = initVoiceRejoin();
    await settle();
    expect(join).not.toHaveBeenCalled();
  });

  it('waits for the gateway before joining', async () => {
    useGatewayStore.setState({ status: 'connecting' });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(500);
    expect(join).not.toHaveBeenCalled();
    useGatewayStore.setState({ status: 'connected' });
    await vi.advanceTimersByTimeAsync(500);
    expect(join).toHaveBeenCalledOnce();
  });

  it('forgets a channel that is gone or no longer allowed', async () => {
    join.mockRejectedValue(new Error('gone'));
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await settle();
    expect(join).toHaveBeenCalledOnce();
    expect(loadVoiceRejoin('alice')).toBeNull();
    expect(useVoiceStore.getState().status).toBe('idle');
  });

  it('retries with backoff while the server is down, then gives up and says so', async () => {
    join.mockImplementation(async (channelId, channelName) => {
      useVoiceStore.getState().setConnecting(channelId, channelName);
      throw new Error('down');
    });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(VOICE_REJOIN_DEADLINE_MS);
    expect(join.mock.calls.length).toBeGreaterThan(3);
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
    expect(useVoiceStore.getState()).toMatchObject({
      status: 'idle',
      error: null,
    });
    expect(loadVoiceRejoin('alice')).toBeNull();
    expect(toasts()).toEqual([
      expect.stringMatching(/Couldn't rejoin General/),
    ]);
  });

  it('is done within the deadline however the attempts go', async () => {
    join.mockImplementation(async (channelId, channelName) => {
      useVoiceStore.getState().setConnecting(channelId, channelName);
      throw new Error('down');
    });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(VOICE_REJOIN_DEADLINE_MS - 1_000);
    expect(useVoiceRejoinStore.getState().pending).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
  });

  it('replaces the connection it left behind at once', async () => {
    // Quit without hanging up: the server still lists this app's connection.
    channelState.mockResolvedValue({
      participants: [{ userId: 'alice', participantSid: 'PA_old' }],
    } as never);
    saveVoiceRejoin('alice', record({ participantSid: 'PA_old' }));
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(500);
    expect(join).toHaveBeenCalledOnce();
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
    expect(useVoiceStore.getState().status).toBe('connected');
  });

  it('stands back at once when another device took the call over', async () => {
    channelState.mockResolvedValue({
      participants: [{ userId: 'alice', participantSid: 'PA_phone' }],
    } as never);
    saveVoiceRejoin('alice', record({ participantSid: 'PA_old' }));
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(500);
    expect(join).not.toHaveBeenCalled();
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
    // That device's call, not this one's to forget or report.
    expect(loadVoiceRejoin('alice')).not.toBeNull();
    expect(toasts()).toEqual([]);
  });

  it('waits out a leftover the server lists without an id', async () => {
    // A server from before participant ids: every sid is ''.
    channelState
      .mockResolvedValueOnce({
        participants: [{ userId: 'alice', participantSid: '' }],
      } as never)
      .mockResolvedValueOnce({
        participants: [{ userId: 'alice', participantSid: '' }],
      } as never);
    saveVoiceRejoin('alice', record({ participantSid: 'PA_old' }));
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(500);
    // Not taken for another device's call: still rejoining.
    expect(join).not.toHaveBeenCalled();
    expect(useVoiceRejoinStore.getState().pending).not.toBeNull();
    await vi.advanceTimersByTimeAsync(VOICE_REJOIN_DEADLINE_MS);
    expect(join).toHaveBeenCalledOnce();
    expect(useVoiceStore.getState().status).toBe('connected');
  });

  it('gives up and says so when a leftover it cannot place never goes', async () => {
    // A record from before connections were noted.
    channelState.mockResolvedValue({
      participants: [{ userId: 'alice' }],
    } as never);
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(VOICE_REJOIN_DEADLINE_MS);
    expect(join).not.toHaveBeenCalled();
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
    expect(loadVoiceRejoin('alice')).toBeNull();
    expect(toasts()).toHaveLength(1);
  });

  it('does not hang on a request that never answers', async () => {
    channelState.mockReturnValue(new Promise(() => {}));
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(VOICE_REJOIN_DEADLINE_MS);
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
    expect(toasts()).toHaveLength(1);
  });

  it('abandons a join that never finishes, so it cannot connect late', async () => {
    join.mockImplementation(async (channelId, channelName) => {
      useVoiceStore.getState().setConnecting(channelId, channelName);
      return new Promise<boolean>(() => {});
    });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(VOICE_REJOIN_DEADLINE_MS);
    expect(abandon).toHaveBeenCalled();
    expect(useVoiceStore.getState().status).toBe('idle');
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
    expect(toasts()).toHaveLength(1);
  });

  it('counts a room that fails to connect as a failed attempt', async () => {
    join.mockImplementationOnce(async (channelId, channelName) => {
      useVoiceStore.getState().setConnecting(channelId, channelName);
      useVoiceStore.getState().setConnected('wss://lk', 'tok', false, false);
      // LiveKit unreachable: the room ends before it connects.
      setTimeout(() => {
        useVoiceStore.getState().disconnect();
        onVoiceRoomDisconnected(DisconnectReason.JOIN_FAILURE);
      }, 100);
      return true;
    });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await settle();
    expect(join).toHaveBeenCalledTimes(2);
    expect(useVoiceStore.getState().status).toBe('connected');
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
  });

  it('stands back while another device is in voice elsewhere', async () => {
    useVoiceParticipantsStore.getState().upsertParticipant('ch2', {
      userId: 'alice',
      isMuted: false,
      isDeafened: false,
      isStreamingVideo: false,
    });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await settle();
    expect(join).not.toHaveBeenCalled();
    // That device's call, not this one's to forget.
    expect(loadVoiceRejoin('alice')).not.toBeNull();
  });

  it('waits out a leftover participant in the same channel', async () => {
    channelState
      .mockResolvedValueOnce({ participants: [{ userId: 'alice' }] } as never)
      .mockResolvedValueOnce({ participants: [{ userId: 'alice' }] } as never);
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(join).not.toHaveBeenCalled();
    await settle();
    expect(join).toHaveBeenCalledOnce();
  });

  it('stops and forgets the call when cancelled', async () => {
    useGatewayStore.setState({ status: 'connecting' });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    forgetVoiceRejoin();
    useGatewayStore.setState({ status: 'connected' });
    await settle();
    expect(join).not.toHaveBeenCalled();
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
    expect(loadVoiceRejoin('alice')).toBeNull();
  });

  it('forgets the call on sign-out', async () => {
    useGatewayStore.setState({ status: 'connecting' });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    useAuthStore.setState({ user: null });
    useGatewayStore.setState({ status: 'connected' });
    await settle();
    expect(join).not.toHaveBeenCalled();
    expect(loadVoiceRejoin('alice')).toBeNull();
  });
});

describe('in a call', () => {
  async function inCall() {
    stop = initVoiceRejoin();
    useVoiceStore.getState().setConnecting('ch1', 'General');
    useVoiceStore.getState().setConnected('wss://lk', 'tok', false, false);
    onVoiceRoomConnected();
  }

  it('records the call once the room is up', async () => {
    await inCall();
    expect(loadVoiceRejoin('alice')).toMatchObject({
      channelId: 'ch1',
      channelName: 'General',
      participantSid: 'PA_mine',
      muted: false,
      deafened: false,
    });
  });

  it('rejoins when the connection is lost', async () => {
    await inCall();
    useVoiceStore.getState().disconnect();
    onVoiceRoomDisconnected(DisconnectReason.SIGNAL_CLOSE);
    await settle();
    expect(join).toHaveBeenCalledOnce();
  });

  it('does not loop on a room that never comes up', async () => {
    join.mockImplementation(async (channelId, channelName) => {
      useVoiceStore.getState().setConnecting(channelId, channelName);
      useVoiceStore.getState().setConnected('wss://lk', 'tok', false, false);
      return true;
    });
    await inCall();
    useVoiceStore.getState().disconnect();
    onVoiceRoomDisconnected(DisconnectReason.SIGNAL_CLOSE);
    await settle();
    useVoiceStore.getState().disconnect();
    onVoiceRoomDisconnected(DisconnectReason.SIGNAL_CLOSE);
    await settle();
    expect(join).toHaveBeenCalledOnce();
  });

  it('stops rejoining a call the server keeps dropping', async () => {
    await inCall();
    // Up long enough that the first drop is not a quick one.
    await vi.advanceTimersByTimeAsync(61_000);
    for (let i = 0; i < 5; i++) {
      useVoiceStore.getState().disconnect();
      onVoiceRoomDisconnected(DisconnectReason.SERVER_SHUTDOWN);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // Back after the first drop and two quick ones; the third stops it.
    expect(join).toHaveBeenCalledTimes(3);
    expect(loadVoiceRejoin('alice')).toBeNull();
  });

  it('stands down when the join it started is cancelled', async () => {
    join.mockImplementation(async (channelId, channelName) => {
      useVoiceStore.getState().setConnecting(channelId, channelName);
      // Cancel hangs up while the join is on its way.
      forgetVoiceRejoin();
      useVoiceStore.getState().disconnect();
      return false;
    });
    saveVoiceRejoin('alice', record());
    stop = initVoiceRejoin();
    await settle();
    expect(join).toHaveBeenCalledOnce();
    expect(useVoiceStore.getState().status).toBe('idle');
    expect(useVoiceRejoinStore.getState().pending).toBeNull();
  });

  it('forgets the call when removed or taken over', async () => {
    await inCall();
    useVoiceStore.getState().disconnect();
    onVoiceRoomDisconnected(DisconnectReason.DUPLICATE_IDENTITY);
    await settle();
    expect(join).not.toHaveBeenCalled();
    expect(loadVoiceRejoin('alice')).toBeNull();
  });

  it('keeps the record of a window that took over', async () => {
    await inCall();
    vi.advanceTimersByTime(1_000);
    saveVoiceRejoin('alice', record({ at: Date.now() }));
    useVoiceStore.getState().disconnect();
    onVoiceRoomDisconnected(DisconnectReason.DUPLICATE_IDENTITY);
    expect(loadVoiceRejoin('alice')).not.toBeNull();
  });

  it('leaves a hang-up alone', async () => {
    await inCall();
    forgetVoiceRejoin();
    useVoiceStore.getState().disconnect();
    onVoiceRoomDisconnected(DisconnectReason.CLIENT_INITIATED);
    await settle();
    expect(join).not.toHaveBeenCalled();
    expect(loadVoiceRejoin('alice')).toBeNull();
  });
});
