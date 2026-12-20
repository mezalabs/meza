import {
  ChannelType,
  getVoiceChannelState,
  useAuthStore,
  useChannelStore,
  useGatewayStore,
  useVoiceParticipantsStore,
  useVoiceStore,
} from '@meza/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollVoiceParticipants } from './voiceParticipantsPolling.ts';

vi.mock('@meza/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@meza/core')>()),
  getVoiceChannelState: vi.fn(),
  getProfile: vi.fn(async () => {}),
  // Classifying server errors is core's, tested there.
  isVoiceAccessDenied: (err: Error) => err.message === 'denied',
}));

const request = vi.mocked(getVoiceChannelState);

const channel = (id: string, over: object = {}) =>
  ({
    id,
    serverId: 'srv1',
    name: id,
    type: ChannelType.VOICE,
    position: 0,
    ...over,
  }) as never;

const answer = (...userIds: string[]) =>
  ({
    participants: userIds.map((userId) => ({
      userId,
      isMuted: false,
      isStreamingVideo: false,
    })),
  }) as never;

/** Requests whose answers the test gives, in the order they were made. */
function holdRequests() {
  const held: {
    channelId: string;
    resolve: (...userIds: string[]) => void;
  }[] = [];
  request.mockImplementation(
    (channelId) =>
      new Promise((resolve) => {
        held.push({ channelId, resolve: (...ids) => resolve(answer(...ids)) });
      }),
  );
  return held;
}

const inVoice = (channelId: string) =>
  (useVoiceParticipantsStore.getState().byChannel[channelId] ?? []).map(
    (p) => p.userId,
  );
const asked = () => request.mock.calls.map(([channelId]) => channelId);
/** Let answers land, without reaching any timer. */
const flush = () => vi.advanceTimersByTimeAsync(0);

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  request.mockReset().mockImplementation(async (id) => answer(`in-${id}`));
  useChannelStore.getState().reset();
  useGatewayStore.getState().reset();
  useVoiceParticipantsStore.getState().clearAll();
});

afterEach(() => {
  stop?.();
  stop = undefined;
  useVoiceStore.getState().disconnect();
  useAuthStore.setState({ user: null });
  vi.useRealTimers();
});

describe('when a server opens', () => {
  it('asks as soon as the channels arrive, not at the next poll', async () => {
    stop = pollVoiceParticipants('srv1');
    await flush();
    expect(asked()).toEqual([]);

    useChannelStore
      .getState()
      .setChannels('srv1', [
        channel('text', { type: ChannelType.TEXT }),
        channel('v1'),
        channel('v2'),
      ]);
    await flush();
    expect(asked()).toEqual(['v1', 'v2']);
    expect(inVoice('v1')).toEqual(['in-v1']);
  });

  it('asks at once for channels already loaded, and once', async () => {
    useChannelStore.getState().setChannels('srv1', [channel('v1')]);
    stop = pollVoiceParticipants('srv1');
    // The sidebar refetches the list on every switch.
    useChannelStore.getState().setChannels('srv1', [channel('v1')]);
    await flush();
    expect(asked()).toEqual(['v1']);
    expect(inVoice('v1')).toEqual(['in-v1']);
  });

  it('leaves other servers alone', async () => {
    stop = pollVoiceParticipants('srv1');
    useChannelStore
      .getState()
      .setChannels('srv2', [channel('other', { serverId: 'srv2' })]);
    await flush();
    expect(asked()).toEqual([]);
  });
});

describe('when the channel list changes', () => {
  beforeEach(async () => {
    useChannelStore.getState().setChannels('srv1', [channel('v1')]);
    stop = pollVoiceParticipants('srv1');
    await flush();
    request.mockClear();
  });

  it('asks about a new voice channel, and only that one', async () => {
    useChannelStore.getState().addChannel(channel('v2'));
    await flush();
    expect(asked()).toEqual(['v2']);
    expect(inVoice('v2')).toEqual(['in-v2']);
  });

  it('asks nothing when a channel is renamed, moved or removed', async () => {
    const store = useChannelStore.getState();
    store.addChannel(channel('text', { type: ChannelType.TEXT }));
    store.updateChannel(channel('v1', { name: 'renamed', position: 4 }));
    store.removeChannel('text');
    await flush();
    expect(asked()).toEqual([]);
  });

  it('does not show who was in a channel that went away and came back', async () => {
    const held = holdRequests();
    await vi.advanceTimersByTimeAsync(10_000);
    useChannelStore.getState().removeChannel('v1');
    expect(inVoice('v1')).toEqual([]);
    // Asked before it went: this answer is out of date.
    held[0]?.resolve('in-v1');
    await flush();
    expect(inVoice('v1')).toEqual([]);

    useChannelStore.getState().addChannel(channel('v1'));
    held[1]?.resolve('bob');
    await flush();
    expect(inVoice('v1')).toEqual(['bob']);
  });
});

describe('after a reconnect', () => {
  it('asks again at once, keeping the list until the answer', async () => {
    useChannelStore.getState().setChannels('srv1', [channel('v1')]);
    stop = pollVoiceParticipants('srv1');
    await flush();

    const held = holdRequests();
    useGatewayStore.getState().incrementReconnectCount();
    await flush();
    expect(held.map((h) => h.channelId)).toEqual(['v1']);
    expect(inVoice('v1')).toEqual(['in-v1']);
    held[0]?.resolve('bob');
    await flush();
    expect(inVoice('v1')).toEqual(['bob']);
  });
});

describe('when a request fails', () => {
  beforeEach(() => {
    useChannelStore.getState().setChannels('srv1', [channel('v1')]);
  });

  it('retries the first one before the next poll', async () => {
    request.mockRejectedValueOnce(new Error('down'));
    stop = pollVoiceParticipants('srv1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(inVoice('v1')).toEqual(['in-v1']);
  });

  it('gives up retrying until the poll, which does not retry', async () => {
    request.mockRejectedValue(new Error('down'));
    stop = pollVoiceParticipants('srv1');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('does not retry a refusal', async () => {
    request.mockRejectedValue(new Error('denied'));
    stop = pollVoiceParticipants('srv1');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(request).toHaveBeenCalledOnce();
  });

  it('does not retry once the channel or the server is left', async () => {
    request.mockRejectedValue(new Error('down'));
    stop = pollVoiceParticipants('srv1');
    await flush();
    useChannelStore.getState().removeChannel('v1');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledOnce();

    useChannelStore.getState().addChannel(channel('v1'));
    await flush();
    stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('what an answer may change', () => {
  beforeEach(() => {
    useChannelStore.getState().setChannels('srv1', [channel('v1')]);
  });

  it('ignores answers that land after switching servers', async () => {
    const held = holdRequests();
    stop = pollVoiceParticipants('srv1');
    stop();
    held[0]?.resolve('bob');
    await flush();
    expect(inVoice('v1')).toEqual([]);
  });

  it('keeps the newer of two answers that land out of order', async () => {
    const held = holdRequests();
    stop = pollVoiceParticipants('srv1');
    useGatewayStore.getState().incrementReconnectCount();
    held[1]?.resolve('new');
    held[0]?.resolve('old');
    await flush();
    expect(inVoice('v1')).toEqual(['new']);
  });

  it('keeps the local user while they join', async () => {
    useAuthStore.setState({ user: { id: 'me' } as never });
    useVoiceStore.getState().setConnecting('v1', 'v1');
    useVoiceParticipantsStore.getState().upsertParticipant('v1', {
      userId: 'me',
      isMuted: false,
      isDeafened: false,
      isStreamingVideo: false,
    });
    stop = pollVoiceParticipants('srv1');
    await flush();
    expect(inVoice('v1')).toEqual(['me', 'in-v1']);
  });
});
