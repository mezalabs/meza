import {
  KEYBINDS,
  type Keybind,
  type KeybindId,
  useKeybindOverridesStore,
  useVoiceStore,
} from '@meza/core';

/** Effective keys of the global binds; none outside a call. */
function globalBinds(): Array<{ id: KeybindId; keys: string }> {
  // Kept through a reconnect, so a key held meanwhile still gets its release.
  const { status } = useVoiceStore.getState();
  if (status !== 'connected' && status !== 'reconnecting') return [];
  const { getEffectiveKeys } = useKeybindOverridesStore.getState();
  return (Object.entries(KEYBINDS) as [KeybindId, Keybind][])
    .filter(([, def]) => def.global)
    .map(([id]) => ({ id, keys: getEffectiveKeys(id) }))
    .filter(({ keys }) => keys);
}

/**
 * Have the desktop app watch the voice binds while in a call, and keep it up to
 * date with the user's overrides. Does nothing on the web. Returns a cleanup.
 */
export function watchGlobalVoiceBinds(
  onEvent: (id: KeybindId, phase: 'press' | 'release') => void,
): () => void {
  const api = window.electronAPI?.voiceHotkeys;
  if (!api) return () => {};

  let sent = '[]';
  const sync = () => {
    const binds = globalBinds();
    const next = JSON.stringify(binds);
    if (next === sent) return;
    sent = next;
    api.set(binds);
  };

  const stops = [
    api.onEvent(({ id, phase }) => {
      if (Object.hasOwn(KEYBINDS, id)) onEvent(id as KeybindId, phase);
    }),
    useVoiceStore.subscribe(sync),
    useKeybindOverridesStore.subscribe(sync),
  ];
  sync();
  return () => {
    for (const stop of stops) stop();
    if (sent !== '[]') api.set([]);
  };
}
