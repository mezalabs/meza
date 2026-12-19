import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceHotkeys } from './voiceHotkeys.js';
import { VoiceKeysHelper } from './voiceKeysHelper.js';

/**
 * A stand-in for meza-voice-keys.exe that speaks its protocol. Watching V
 * presses it at once; watching F9 (120) crashes.
 */
const FAKE = `
  require('node:readline').createInterface({ input: process.stdin })
    .on('line', (line) => {
      const [command, ...args] = line.split(' ');
      if (command === 'char') {
        console.log('char ' + args[0] + (args[0] === '63' ? ' 191 1 0' : ' 0 0 0'));
      } else if (args.includes('120')) {
        console.log('down 120');
        setTimeout(() => process.exit(3), 20);
      } else if (args.includes('86')) {
        console.log('down 86');
      }
    })
    .on('close', () => process.exit(0));
  console.log('ready');
`;

let helper: VoiceKeysHelper;
let events: string[];
let hotkeys: VoiceHotkeys;
const use = (file: string, args: string[]) => {
  helper = new VoiceKeysHelper(file, args);
  events = [];
  hotkeys = new VoiceHotkeys(helper, (e) => events.push(`${e.phase} ${e.id}`));
};
const error = vi.spyOn(console, 'error');

beforeEach(() => {
  error.mockReset().mockImplementation(() => {});
  use(process.execPath, ['-e', FAKE]);
});
afterEach(() => helper.stop());

describe('VoiceKeysHelper', () => {
  it('passes on keys, and starts again after a stop', async () => {
    for (let i = 0; i < 2; i++) {
      events.length = 0;
      await hotkeys.setBinds([{ id: 'push-to-mute', keys: 'v' }]);
      await vi.waitFor(() => expect(events).toEqual(['press push-to-mute']), {
        timeout: 5_000,
      });
      hotkeys.stop();
      expect(events).toEqual(['press push-to-mute', 'release push-to-mute']);
    }
    expect(error).not.toHaveBeenCalled();
  });

  it('looks up characters in the layout', async () => {
    expect(
      await Promise.all([...'??é😀'].map((c) => helper.charToKey(c))),
    ).toEqual([
      { vk: 191, modifiers: 1, decimal: false },
      { vk: 191, modifiers: 1, decimal: false },
      { vk: 0, modifiers: 0, decimal: false },
      null,
    ]);
  });

  it('releases holds when the helper dies, and works in the next call', async () => {
    await hotkeys.setBinds([{ id: 'push-to-mute', keys: 'f9' }]);
    await vi.waitFor(
      () =>
        expect(events).toEqual(['press push-to-mute', 'release push-to-mute']),
      { timeout: 5_000 },
    );
    expect(error).toHaveBeenCalledOnce();
    events.length = 0;
    await hotkeys.setBinds([{ id: 'push-to-mute', keys: 'v' }]);
    await vi.waitFor(() => expect(events).toEqual(['press push-to-mute']), {
      timeout: 5_000,
    });
  });

  it('carries on without a helper that cannot start', async () => {
    use('/nonexistent/meza-voice-keys.exe', []);
    await hotkeys.setBinds([
      { id: 'push-to-mute', keys: 'v' },
      { id: 'toggle-mute', keys: 'shift+?' },
    ]);
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(events).toEqual([]);
    hotkeys.stop();
  });
});
