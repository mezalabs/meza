// electron-builder afterPack hook: each platform's package must hold its
// native helpers. electron-builder only warns when an extraResources file is
// missing, and the app quietly does without, so nobody would notice.

import checkShareAudio from './check-share-audio.mjs';
import checkVoiceKeys from './check-voice-keys.mjs';

export default async function afterPack(context) {
  checkVoiceKeys(context);
  checkShareAudio(context);
}
