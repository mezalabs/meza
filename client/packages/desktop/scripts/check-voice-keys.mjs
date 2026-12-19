// electron-builder afterPack hook: a Windows package must hold the voice key
// helper. electron-builder only warns when an extraResources file is missing,
// and the app falls back to focus-only binds without it, so nobody would
// notice.

import { readFileSync } from 'node:fs';
import path from 'node:path';

export default function checkVoiceKeys({ electronPlatformName, appOutDir }) {
  if (electronPlatformName !== 'win32') return;
  const exe = path.join(appOutDir, 'resources', 'meza-voice-keys.exe');
  let magic;
  try {
    magic = readFileSync(exe).toString('latin1', 0, 2);
  } catch (cause) {
    throw new Error(
      `${exe} is missing; run scripts/build-voice-keys.mjs first`,
      { cause },
    );
  }
  if (magic !== 'MZ') throw new Error(`${exe} is not a Windows executable`);
}
