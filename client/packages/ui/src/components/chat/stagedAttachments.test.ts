import { describe, expect, it } from 'vitest';
import { StagedStash, stagedIn } from './stagedAttachments.ts';

const file = (id: string, channelId: string) => ({ id, channelId });
const ref = (id: string) => ({ id });

describe('stagedIn', () => {
  it('shows and sends only what was staged in this channel', () => {
    const staged = [
      file('a', 'general'),
      file('b', 'private'),
      file('c', 'general'),
    ];
    expect(stagedIn(staged, 'general').map((f) => f.id)).toEqual(['a', 'c']);
    expect(stagedIn(staged, 'private').map((f) => f.id)).toEqual(['b']);
    expect(stagedIn(staged, 'random')).toEqual([]);
  });
});

describe('StagedStash', () => {
  it('gives a channel back what it set aside, once', () => {
    const s = new StagedStash<
      ReturnType<typeof file>,
      ReturnType<typeof ref>
    >();
    s.put('general', { files: [file('a', 'general')], refs: [ref('r')] });
    expect(s.take('private')).toEqual({ files: [], refs: [] });
    expect(s.take('general')).toEqual({
      files: [file('a', 'general')],
      refs: [ref('r')],
    });
    expect(s.take('general')).toEqual({ files: [], refs: [] });
  });

  it('keeps nothing for a channel with nothing staged', () => {
    const s = new StagedStash<
      ReturnType<typeof file>,
      ReturnType<typeof ref>
    >();
    s.put('general', { files: [file('a', 'general')], refs: [] });
    s.put('general', { files: [], refs: [] });
    expect(s.has('general')).toBe(false);
  });

  it('forgets what a send carried, even after the pane moved on', () => {
    // Send pressed in #general, the pane switched to #private mid-upload,
    // so #general's files were set aside; the send then succeeded.
    const s = new StagedStash<
      ReturnType<typeof file>,
      ReturnType<typeof ref>
    >();
    s.put('general', {
      files: [file('sent', 'general'), file('later', 'general')],
      refs: [ref('r1'), ref('r2')],
    });
    s.dropSent('general', new Set(['sent']), new Set(['r1']));
    expect(s.take('general')).toEqual({
      files: [file('later', 'general')],
      refs: [ref('r2')],
    });
  });

  it('a send clearing everything leaves the channel empty', () => {
    const s = new StagedStash<
      ReturnType<typeof file>,
      ReturnType<typeof ref>
    >();
    s.put('general', { files: [file('a', 'general')], refs: [] });
    s.dropSent('general', new Set(['a']), new Set());
    expect(s.has('general')).toBe(false);
    s.dropSent('nowhere', new Set(['x']), new Set());
    expect(s.has('nowhere')).toBe(false);
  });
});
