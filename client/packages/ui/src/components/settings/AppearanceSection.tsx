import { updateProfile, useAuthStore } from '@meza/core';
import { useState } from 'react';
import { useTilingStore } from '../../stores/tiling.ts';
import { EMOJI_BASE_SIZE_PX } from '../shared/emojiConstants.ts';
import { TwemojiImg } from '../shared/TwemojiImg.tsx';
import {
  SettingsGroup,
  SettingsPage,
  SwitchRow,
  useInstantSave,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';

const saveError = (err: unknown) =>
  settingsErrorMessage(err, "Couldn't save this setting. Try again.");

export function AppearanceSection() {
  const user = useAuthStore((s) => s.user);
  const instantSave = useInstantSave();
  const savedScale = user?.emojiScale ?? 1;
  // While dragging, the slider shows a draft; it saves once on release.
  const [draftScale, setDraftScale] = useState<number | null>(null);
  const simpleMode = user?.simpleMode ?? false;
  const [simpleModeSaving, setSimpleModeSaving] = useState(false);

  if (!user) return null;

  const emojiScale = draftScale ?? savedScale;

  async function commitEmojiScale() {
    if (draftScale === null) return;
    const value = draftScale;
    if (value === savedScale) {
      setDraftScale(null);
      return;
    }
    await instantSave(() => updateProfile({ emojiScale: value }), saveError);
    // Saved: the store now holds it. Failed: back to the saved size.
    setDraftScale(null);
  }

  async function handleSimpleModeToggle(next: boolean) {
    if (simpleModeSaving) return;
    setSimpleModeSaving(true);
    const ok = await instantSave(
      () => updateProfile({ simpleMode: next }),
      saveError,
    );
    if (ok && next) useTilingStore.getState().resetLayout();
    setSimpleModeSaving(false);
  }

  const previewSize = EMOJI_BASE_SIZE_PX * emojiScale;

  return (
    <SettingsPage
      title="Appearance"
      description="Changes save as soon as you make them."
    >
      <SettingsGroup title="Layout">
        <SwitchRow
          id="settings-simple-mode"
          label="Simple layout"
          description="Show one conversation at a time, without split panes. Turning this on closes any panes you've split."
          checked={simpleMode}
          disabled={simpleModeSaving}
          onChange={handleSimpleModeToggle}
        />
      </SettingsGroup>

      <SettingsGroup
        title="Emoji size"
        description="How large emojis appear in messages."
      >
        <div className="flex items-center gap-4">
          <input
            id="settings-emoji-scale"
            type="range"
            aria-label="Emoji size"
            aria-valuetext={`${emojiScale.toFixed(1)} times`}
            min={0.5}
            max={5}
            step={0.5}
            value={emojiScale}
            onChange={(e) => setDraftScale(Number(e.target.value))}
            onPointerUp={commitEmojiScale}
            onKeyUp={commitEmojiScale}
            onBlur={commitEmojiScale}
            className="flex-1 accent-accent"
          />
          <span className="w-12 text-right text-sm tabular-nums text-text-muted">
            {emojiScale.toFixed(1)}x
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-block rounded bg-bg-surface px-2 py-1 text-center">
            <TwemojiImg emoji="🔥" size={previewSize} />
          </span>
          <span className="text-xs text-text-subtle">
            Preview ({Math.round(previewSize)}px)
          </span>
        </div>
      </SettingsGroup>
    </SettingsPage>
  );
}
