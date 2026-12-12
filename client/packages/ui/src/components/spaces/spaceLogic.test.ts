import { type SpaceEntry, SpaceEntryKind, SpaceRetention } from '@meza/core';
import { describe, expect, it } from 'vitest';
import {
  entryActionSpecs,
  entryMeta,
  folderDepth,
  historyBack,
  historyForward,
  historyGo,
  initialHistory,
  initialViewMode,
  isPreviewable,
  openBehavior,
  viewerAttachment,
} from './spaceLogic.ts';

function entry(over: Partial<SpaceEntry>): SpaceEntry {
  return {
    id: 'e1',
    parentId: 'root',
    kind: SpaceEntryKind.FILE,
    name: 'deck.pdf',
    retention: SpaceRetention.KEPT,
    sourceMessageId: '',
    ...over,
  } as SpaceEntry;
}

function file(
  contentType: string,
  over: Partial<SpaceEntry> = {},
  filename = over.name ?? 'deck.pdf',
) {
  return entry({
    attachment: {
      contentType,
      filename,
      encryptedKey: new Uint8Array(8),
      sizeBytes: 963_174n,
    } as SpaceEntry['attachment'],
    ...over,
  });
}

const keys = (e: SpaceEntry, manage: boolean, touch: boolean) =>
  entryActionSpecs(e, manage, { touch }).map((a) => a.key);

describe('folder history', () => {
  it('goes, backs and forwards like a file manager', () => {
    let h = initialHistory();
    h = historyGo(h, 'a', 'root');
    h = historyGo(h, 'b');
    expect(h).toEqual({ current: 'b', back: ['root', 'a'], forward: [] });
    h = historyBack(h);
    expect(h).toEqual({ current: 'a', back: ['root'], forward: ['b'] });
    h = historyForward(h);
    expect(h).toEqual({ current: 'b', back: ['root', 'a'], forward: [] });
  });

  it('ignores going to the folder already shown', () => {
    const h = historyGo(initialHistory('a'), 'a');
    expect(h.back).toEqual([]);
  });

  it('clears forward on a new visit', () => {
    let h = historyGo(initialHistory('root'), 'a');
    h = historyBack(h);
    h = historyGo(h, 'c');
    expect(h.forward).toEqual([]);
    expect(h.back).toEqual(['root']);
  });

  it('does nothing at either end', () => {
    const h = initialHistory('root');
    expect(historyBack(h)).toBe(h);
    expect(historyForward(h)).toBe(h);
  });

  it('counts depth from the breadcrumbs', () => {
    expect(folderDepth([])).toBe(0);
    expect(folderDepth([{ id: 'root' }])).toBe(0);
    expect(folderDepth([{ id: 'root' }, { id: 'a' }, { id: 'b' }])).toBe(2);
  });
});

describe('initialViewMode', () => {
  it('keeps a saved choice', () => {
    expect(initialViewMode('icons', true)).toBe('icons');
    expect(initialViewMode('details', false)).toBe('details');
  });
  it('defaults to a list on touch and icons with a mouse', () => {
    expect(initialViewMode(null, true)).toBe('details');
    expect(initialViewMode(null, false)).toBe('icons');
    expect(initialViewMode('junk', true)).toBe('details');
  });
});

describe('openBehavior', () => {
  const touch = { touch: true, covered: false };
  const mouse = { touch: false, covered: false };
  it('opens folders and views images either way', () => {
    const folder = entry({ kind: SpaceEntryKind.FOLDER });
    expect(openBehavior(folder, touch)).toBe('folder');
    expect(openBehavior(file('image/png', { name: 'a.png' }), touch)).toBe(
      'view',
    );
    expect(openBehavior(file('image/png', { name: 'a.png' }), mouse)).toBe(
      'view',
    );
  });
  it('views text, code, video and audio either way', () => {
    for (const [ct, name] of [
      ['text/plain', 'notes.txt'],
      ['', 'main.go'],
      ['video/mp2t', 'index.ts'],
      ['video/mp4', 'clip.mp4'],
      ['audio/mpeg', 'song.mp3'],
      ['', 'run.sh'],
    ]) {
      expect(openBehavior(file(ct, { name }), touch), name).toBe('view');
      expect(openBehavior(file(ct, { name }), mouse), name).toBe('view');
    }
  });
  it('never views a program, under either name', () => {
    expect(openBehavior(file('', { name: 'setup.exe' }), mouse)).toBe(
      'download',
    );
    // Renamed in the Space to look harmless; the original name still counts.
    const renamed = file('text/plain', { name: 'notes.txt' }, 'setup.exe');
    expect(isPreviewable(renamed)).toBe(false);
    expect(openBehavior(renamed, touch)).toBe('sheet');
  });
  it('types a renamed entry by its original name when the shown one has none', () => {
    expect(isPreviewable(file('', { name: 'My notes' }, 'notes.md'))).toBe(
      true,
    );
  });
  it('gives the viewer the shown name and keeps the original', () => {
    const e = file('text/plain', { name: 'Shown.txt' }, 'orig.txt');
    expect(viewerAttachment(e)).toMatchObject({
      filename: 'Shown.txt',
      altFilename: 'orig.txt',
    });
    expect(viewerAttachment(entry({ kind: SpaceEntryKind.FOLDER }))).toBeNull();
  });
  it('offers the sheet for other files on touch, downloads with a mouse', () => {
    expect(openBehavior(file('application/pdf'), touch)).toBe('sheet');
    expect(openBehavior(file('application/pdf'), mouse)).toBe('download');
  });
  it('reveals a spoiler first', () => {
    expect(
      openBehavior(file('image/png', { name: 'a.png' }), {
        touch: true,
        covered: true,
      }),
    ).toBe('reveal');
  });
});

describe('entryActionSpecs', () => {
  it('stages a share on touch and posts with a mouse', () => {
    const f = file('application/pdf');
    const touch = entryActionSpecs(f, false, { touch: true });
    const mouse = entryActionSpecs(f, false, { touch: false });
    expect(touch.find((a) => a.key === 'share')?.label).toBe('Add to message');
    expect(mouse.find((a) => a.key === 'share')?.label).toBe('Share to chat');
  });

  it('gives managers move, rename and remove', () => {
    const f = file('application/pdf', { sourceMessageId: 'm1' });
    expect(keys(f, true, true)).toEqual([
      'download',
      'chat',
      'share',
      'move',
      'rename',
      'remove',
    ]);
    expect(keys(f, false, true)).toEqual(['download', 'chat', 'share']);
  });

  it('only files an uploads entry, and never shares it', () => {
    const f = file('image/png', {
      retention: SpaceRetention.INBOX,
      sourceMessageId: 'm1',
    });
    expect(keys(f, true, true)).toEqual(['download', 'chat', 'move']);
    expect(
      entryActionSpecs(f, true, { touch: true }).find((a) => a.key === 'move')
        ?.label,
    ).toBe('File in Space…');
  });

  it('offers nothing on the uploads folder itself', () => {
    expect(keys(entry({ kind: SpaceEntryKind.INBOX }), true, true)).toEqual([]);
  });

  it('names the entry in every accessible label', () => {
    for (const a of entryActionSpecs(
      file('application/pdf', { sourceMessageId: 'm1' }),
      true,
      { touch: true },
    ))
      expect(a.ariaLabel).toContain('deck.pdf');
  });
});

describe('entryMeta', () => {
  const fmt = () => 'Dec 10, 2026';
  const ts = { seconds: 1_797_000_000n } as SpaceEntry['createdAt'];
  it('joins size and date for files', () => {
    expect(entryMeta(file('application/pdf', { createdAt: ts }), fmt)).toBe(
      '940.6 KB · Dec 10, 2026',
    );
  });
  it('calls folders folders', () => {
    expect(entryMeta(entry({ kind: SpaceEntryKind.FOLDER }), fmt)).toBe(
      'Folder',
    );
  });
  it('explains the uploads folder', () => {
    expect(entryMeta(entry({ kind: SpaceEntryKind.INBOX }), fmt)).toBe(
      'Posted in this channel',
    );
  });
});
