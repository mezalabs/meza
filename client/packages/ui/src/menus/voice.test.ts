import { describe, expect, it } from 'vitest';
import { arrange } from './layout.ts';
import { userMenu } from './user.ts';
import { voiceEntries } from './voice.ts';

const ids = (entries: ReturnType<typeof voiceEntries>) =>
  arrange(entries).map((r) => (r.type === 'separator' ? '—' : r.entry.id));

describe('voiceEntries', () => {
  it('nothing for yourself', () => {
    expect(
      voiceEntries({ isSelf: true, streaming: true, locallyMuted: false }),
    ).toEqual([]);
  });

  it('volume and Mute for Me for someone else', () => {
    expect(
      ids(
        voiceEntries({ isSelf: false, streaming: false, locallyMuted: false }),
      ),
    ).toEqual(['voice-volume', 'voice-mute']);
  });

  it('Watch Stream while they share their screen', () => {
    expect(
      ids(
        voiceEntries({ isSelf: false, streaming: true, locallyMuted: false }),
      ),
    ).toEqual(['watch-stream', '—', 'voice-volume', 'voice-mute']);
  });

  it('Mute for Me shows its state', () => {
    const [, mute] = voiceEntries({
      isSelf: false,
      streaming: false,
      locallyMuted: true,
    });
    expect(mute).toMatchObject({ kind: 'check', checked: true });
  });

  it('slots into the user menu between primary and personal', () => {
    const entries = [
      ...userMenu({
        isSelf: false,
        relationship: 'friends',
        isBlocked: false,
        devMode: false,
      }),
      ...voiceEntries({ isSelf: false, streaming: true, locallyMuted: false }),
    ];
    expect(ids(entries)).toEqual([
      'profile',
      'message',
      'watch-stream',
      '—',
      'voice-volume',
      'voice-mute',
      '—',
      'friend-remove',
      '—',
      'block',
      'report',
    ]);
  });
});
