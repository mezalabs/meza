import { beforeEach, describe, expect, it } from 'vitest';
import { useGatewayStore } from '../store/gateway.ts';
import { useMessageStore } from '../store/messages.ts';
import {
  beginLatestFetch,
  isLatestFresh,
  markStale,
  onGatewayReady,
} from './message-freshness.ts';

const CH = 'ch1';

function connect() {
  useGatewayStore.getState().setStatus('connected');
  onGatewayReady();
}

function fetchLatest(channelId = CH) {
  const done = beginLatestFetch(channelId);
  useMessageStore.getState().hydrateMessages(channelId, [], false);
  done();
}

beforeEach(() => {
  useMessageStore.getState().reset();
  useGatewayStore.getState().reset();
  connect();
});

describe('message freshness', () => {
  it('is fresh after a latest-page fetch on the current connection', () => {
    expect(isLatestFresh(CH)).toBe(false);
    fetchLatest();
    expect(isLatestFresh(CH)).toBe(true);
    expect(isLatestFresh('other')).toBe(false);
  });

  it('is forgotten when the socket drops, and stays forgotten after it reconnects', () => {
    fetchLatest();
    useGatewayStore.getState().setStatus('reconnecting');
    expect(isLatestFresh(CH)).toBe(false);
    connect();
    expect(isLatestFresh(CH)).toBe(false);
  });

  it('is forgotten by a READY, even without a status change', () => {
    fetchLatest();
    onGatewayReady();
    expect(isLatestFresh(CH)).toBe(false);
  });

  it('marks the windows a disconnect may have left with a hole', () => {
    const message = { id: 'm1', channelId: CH } as never;
    useMessageStore.getState().addMessage(CH, message);
    expect(useMessageStore.getState().gaps[CH]).toBeUndefined();
    useGatewayStore.getState().setStatus('reconnecting');
    expect(useMessageStore.getState().gaps[CH]).toEqual({
      first: 'm1',
      last: 'm1',
    });
  });

  it('does not count a fetch that spanned a disconnect', () => {
    const done = beginLatestFetch(CH);
    useGatewayStore.getState().setStatus('reconnecting');
    connect();
    useMessageStore.getState().hydrateMessages(CH, [], false);
    done();
    expect(isLatestFresh(CH)).toBe(false);
  });

  it('does not count a fetch started while disconnected', () => {
    useGatewayStore.getState().setStatus('disconnected');
    const done = beginLatestFetch(CH);
    useMessageStore.getState().hydrateMessages(CH, [], false);
    done();
    useGatewayStore.getState().setStatus('connected');
    expect(isLatestFresh(CH)).toBe(false);
  });

  it('is not fresh once the window no longer reaches the present', () => {
    fetchLatest();
    useMessageStore.setState((s) => {
      s.viewMode[CH] = 'historical';
    });
    expect(isLatestFresh(CH)).toBe(false);
    useMessageStore.setState((s) => {
      s.viewMode[CH] = 'live';
      s.hasMoreAfter[CH] = true;
    });
    expect(isLatestFresh(CH)).toBe(false);
  });

  it('is not fresh after the store is reset (logout)', () => {
    fetchLatest();
    useMessageStore.getState().reset();
    expect(isLatestFresh(CH)).toBe(false);
  });

  it('can be marked stale', () => {
    fetchLatest();
    markStale(CH);
    expect(isLatestFresh(CH)).toBe(false);
  });
});
