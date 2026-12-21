// A Linux package must hold the share audio helper as an executable ELF.

import { accessSync, constants, readFileSync } from 'node:fs';
import path from 'node:path';

export default function checkShareAudio({ electronPlatformName, appOutDir }) {
  if (electronPlatformName !== 'linux') return;
  const file = path.join(appOutDir, 'resources', 'meza-share-audio');
  let magic;
  try {
    magic = readFileSync(file).subarray(0, 4);
    accessSync(file, constants.X_OK);
  } catch (cause) {
    throw new Error(
      `${file} is missing or not executable; run scripts/build-share-audio.mjs --release first`,
      { cause },
    );
  }
  if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    throw new Error(`${file} is not a Linux executable`);
  }
}
