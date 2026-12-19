import {
  KEYBINDS,
  type Keybind,
  type KeybindCategory,
  type KeybindId,
  useKeybindOverridesStore,
} from '@meza/core';
import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react';
import { KeybindRecorder } from './KeybindRecorder.tsx';
import {
  buttonStyles,
  SettingsGroup,
  SettingsPage,
} from './SettingsPrimitives.tsx';

const CATEGORY_LABELS: Record<KeybindCategory, string> = {
  navigation: 'Navigation',
  tiling: 'Split panes',
  voice: 'Voice (while connected)',
  channels: 'Channels',
};

const CATEGORY_ORDER: KeybindCategory[] = [
  'navigation',
  'voice',
  'channels',
  'tiling',
];

/** The desktop app can read the voice binds without focus (Windows only). */
const VOICE_WITHOUT_FOCUS =
  typeof window !== 'undefined' &&
  window.electronAPI?.voiceHotkeys !== undefined;

export function KeybindsSection() {
  const overrides = useKeybindOverridesStore((s) => s.overrides);

  const entries = Object.entries(KEYBINDS) as [KeybindId, Keybind][];
  const grouped = new Map<KeybindCategory, [KeybindId, Keybind][]>();
  for (const [id, def] of entries) {
    const category = def.category ?? 'navigation';
    if (!grouped.has(category)) grouped.set(category, []);
    const list = grouped.get(category);
    if (list) list.push([id, def]);
  }

  const hasOverrides = Object.keys(overrides).length > 0;

  return (
    <SettingsPage
      title="Keyboard Shortcuts"
      description="Click a shortcut to record a new one. Press Escape to cancel."
      actions={
        hasOverrides && (
          <button
            type="button"
            onClick={() => useKeybindOverridesStore.getState().resetAll()}
            className={buttonStyles.ghost}
          >
            <ArrowCounterClockwiseIcon size={14} aria-hidden="true" />
            Reset All
          </button>
        )
      }
    >
      {CATEGORY_ORDER.map((category) => {
        const items = grouped.get(category);
        if (!items || items.length === 0) return null;
        return (
          <SettingsGroup
            key={category}
            title={CATEGORY_LABELS[category]}
            description={
              category === 'voice' && VOICE_WITHOUT_FOCUS
                ? 'During a call, these also work while you use another app or a game. Windows blocks them while an app running as administrator has focus.'
                : undefined
            }
          >
            <div className="flex flex-col divide-y divide-border/40">
              {items.map(([id, def]) => {
                const effectiveKeys = useKeybindOverridesStore
                  .getState()
                  .getEffectiveKeys(id);
                const isOverridden = overrides[id] !== undefined;

                return (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-4 py-2"
                  >
                    <div className="flex flex-col">
                      <span className="text-sm text-text">{def.label}</span>
                      {def.type === 'hold' && (
                        <span className="text-xs text-text-subtle">
                          Hold to activate
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <KeybindRecorder
                        keybindId={id}
                        currentKeys={effectiveKeys}
                      />
                      {isOverridden && (
                        <button
                          type="button"
                          onClick={() =>
                            useKeybindOverridesStore
                              .getState()
                              .clearOverride(id)
                          }
                          className="rounded p-1 text-text-subtle hover:bg-bg-surface hover:text-text"
                          title="Reset to default"
                          aria-label={`Reset ${def.label} to default`}
                        >
                          <ArrowCounterClockwiseIcon
                            size={14}
                            aria-hidden="true"
                          />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </SettingsGroup>
        );
      })}
    </SettingsPage>
  );
}
