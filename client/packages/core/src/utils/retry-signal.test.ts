import { beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Map<string, () => void>();
let visibilityState = 'visible';
vi.stubGlobal('window', {
  addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
});
vi.stubGlobal('document', {
  get visibilityState() {
    return visibilityState;
  },
  addEventListener: (type: string, fn: () => void) =>
    listeners.set(`document:${type}`, fn),
});

const { noteAppLeft, noteAppResumed, useRetrySignal } = await import(
  './retry-signal.ts'
);
const { useGatewayStore } = await import('../store/gateway.ts');

function setVisibility(state: 'hidden' | 'visible') {
  visibilityState = state;
  listeners.get('document:visibilitychange')?.();
}

const tries = () => useRetrySignal.getState().tries;

beforeEach(() => {
  setVisibility('visible');
  useRetrySignal.setState({ tries: 0 });
});

describe('app resume', () => {
  it('counts a return to the front', () => {
    setVisibility('hidden');
    expect(tries()).toBe(0);
    setVisibility('visible');
    expect(tries()).toBe(1);
  });

  it('counts a return once, however many sources report it', () => {
    // Capacitor: appStateChange and visibilitychange both fire.
    noteAppLeft();
    setVisibility('hidden');
    setVisibility('visible');
    noteAppResumed();
    expect(tries()).toBe(1);
  });

  it('does not count being shown without having been away', () => {
    noteAppResumed();
    setVisibility('visible');
    expect(tries()).toBe(0);
  });

  it('counts coming back online', () => {
    listeners.get('online')?.();
    expect(tries()).toBe(1);
  });

  it('counts connecting to the gateway again, when the network is surely back', () => {
    useGatewayStore.getState().setStatus('reconnecting');
    expect(tries()).toBe(0);
    useGatewayStore.getState().setStatus('connected');
    expect(tries()).toBe(1);
    useGatewayStore.getState().setStatus('connected');
    expect(tries()).toBe(1);
  });
});
