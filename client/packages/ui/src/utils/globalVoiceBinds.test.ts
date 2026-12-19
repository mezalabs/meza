import {
  KEYBINDS,
  type Keybind,
  useKeybindOverridesStore,
  useVoiceStore,
} from '@meza/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchGlobalVoiceBinds } from './globalVoiceBinds.ts';

const set = vi.fn();
let send: (event: { id: string; phase: 'press' | 'release' }) => void;
const onEvent = vi.fn();
let stop: () => void;

beforeEach(() => {
  vi.stubGlobal('window', {
    electronAPI: {
      voiceHotkeys: {
        set,
        onEvent: (callback: typeof send) => {
          send = callback;
          return () => {};
        },
      },
    },
  });
  stop = watchGlobalVoiceBinds(onEvent);
});

afterEach(() => {
  stop();
  useVoiceStore.getState().disconnect();
  useKeybindOverridesStore.setState({ overrides: {} });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const defaults = [
  { id: 'toggle-mute', keys: 'ctrl+shift+m' },
  { id: 'toggle-deafen', keys: 'ctrl+shift+d' },
];

it('sends the voice binds for the length of a call', () => {
  expect(set).not.toHaveBeenCalled();
  useVoiceStore.getState().setConnecting('c', 'General');
  expect(set).not.toHaveBeenCalled();
  useVoiceStore.getState().setConnected('url', 'token', true, false);
  expect(set.mock.calls).toEqual([[defaults]]);
  useVoiceStore.getState().setReconnecting();
  expect(set).toHaveBeenCalledTimes(1);
  useVoiceStore.getState().disconnect();
  expect(set).toHaveBeenLastCalledWith([]);
});

it('sends changed voice binds, and no others', () => {
  useVoiceStore.getState().setConnected('url', 'token', true, false);
  const setKeys = (overrides: object) =>
    useKeybindOverridesStore.setState({ overrides });
  setKeys({ 'mark-channel-read': 'f1' });
  expect(set).toHaveBeenCalledTimes(1);
  setKeys({ 'push-to-mute': 'v', 'toggle-deafen': '' });
  expect(set).toHaveBeenLastCalledWith([
    defaults[0],
    { id: 'push-to-mute', keys: 'v' },
  ]);
});

it('stops the keys on cleanup, and passes on known binds only', () => {
  useVoiceStore.getState().setConnected('url', 'token', true, false);
  send({ id: 'toggle-mute', phase: 'press' });
  send({ id: 'nonsense', phase: 'press' });
  expect(onEvent.mock.calls).toEqual([['toggle-mute', 'press']]);
  stop();
  expect(set).toHaveBeenLastCalledWith([]);
});

// SYNC: GLOBAL_IDS in client/packages/desktop/src/main/voiceHotkeys.ts.
it('makes only the four voice binds global', () => {
  const ids = Object.entries(KEYBINDS as Record<string, Keybind>)
    .filter(([, def]) => def.global)
    .map(([id]) => id);
  expect(ids).toEqual([
    'toggle-mute',
    'toggle-deafen',
    'push-to-mute',
    'push-to-deafen',
  ]);
});
