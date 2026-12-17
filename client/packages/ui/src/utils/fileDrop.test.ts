import { describe, expect, it } from 'vitest';
import {
  type ChatDropState,
  chatDropBlockReason,
  chatDropLabel,
  type DropItemLike,
  extractDroppedFiles,
  isExternalFileDrag,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  pastedFiles,
  planAttachments,
  skippedNotices,
} from './fileDrop.ts';

/** A file that reports `size` without allocating it. */
function file(name: string, size = 1): File {
  return Object.defineProperty(new File([], name), 'size', { value: size });
}

function fileItem(f: File | null, isDirectory = false): DropItemLike {
  return {
    kind: 'file',
    getAsFile: () => f,
    webkitGetAsEntry: () => (f || isDirectory ? { isDirectory } : null),
  };
}

const stringItem: DropItemLike = {
  kind: 'string',
  getAsFile: () => null,
};

describe('isExternalFileDrag', () => {
  it('accepts an OS file drag', () => {
    expect(isExternalFileDrag(['Files'], false)).toBe(true);
    expect(isExternalFileDrag(['text/uri-list', 'Files'], false)).toBe(true);
  });

  it('ignores text, links and Space entries', () => {
    expect(isExternalFileDrag(['text/plain'], false)).toBe(false);
    expect(isExternalFileDrag(['text/uri-list', 'text/html'], false)).toBe(
      false,
    );
    expect(isExternalFileDrag(['application/x-meza-space-entry'], false)).toBe(
      false,
    );
    expect(isExternalFileDrag([], false)).toBe(false);
    expect(isExternalFileDrag(null, false)).toBe(false);
  });

  it('ignores an image dragged from inside the app, which also lists Files', () => {
    expect(isExternalFileDrag(['text/uri-list', 'Files'], true)).toBe(false);
  });
});

describe('extractDroppedFiles', () => {
  it('takes every file and skips string items', () => {
    const a = file('a.png');
    const b = file('b.pdf');
    expect(
      extractDroppedFiles({ items: [fileItem(a), stringItem, fileItem(b)] }),
    ).toEqual({ files: [a, b], folders: 0, unreadable: 0 });
  });

  it('skips and counts folders', () => {
    const a = file('a.txt');
    expect(
      extractDroppedFiles({
        items: [fileItem(null, true), fileItem(a), fileItem(null, true)],
      }),
    ).toEqual({ files: [a], folders: 2, unreadable: 0 });
  });

  it('counts file items that yield no file', () => {
    expect(extractDroppedFiles({ items: [fileItem(null)] })).toEqual({
      files: [],
      folders: 0,
      unreadable: 1,
    });
  });

  it('survives webkitGetAsEntry throwing', () => {
    const a = file('a.txt');
    const item: DropItemLike = {
      kind: 'file',
      getAsFile: () => a,
      webkitGetAsEntry: () => {
        throw new Error('nope');
      },
    };
    expect(extractDroppedFiles({ items: [item] }).files).toEqual([a]);
  });

  it('falls back to files when there are no items', () => {
    const a = file('a.txt');
    expect(extractDroppedFiles({ files: [a] }).files).toEqual([a]);
    expect(extractDroppedFiles({ items: [], files: [a] }).files).toEqual([a]);
    expect(extractDroppedFiles(null)).toEqual({
      files: [],
      folders: 0,
      unreadable: 0,
    });
  });
});

describe('planAttachments', () => {
  it('accepts files under the limits', () => {
    const fs = [file('a'), file('b')];
    expect(planAttachments(fs, 0)).toEqual({
      accepted: fs,
      tooLarge: [],
      overLimit: 0,
    });
  });

  it('keeps the server’s 50 MB limit, inclusive', () => {
    const exact = file('exact', MAX_ATTACHMENT_BYTES);
    const big = file('big', MAX_ATTACHMENT_BYTES + 1);
    const plan = planAttachments([exact, big], 0);
    expect(plan.accepted).toEqual([exact]);
    expect(plan.tooLarge).toEqual(['big']);
  });

  it('fills what room the message has left', () => {
    const fs = Array.from({ length: 5 }, (_, i) => file(`f${i}`));
    const plan = planAttachments(fs, MAX_ATTACHMENTS - 2);
    expect(plan.accepted).toEqual(fs.slice(0, 2));
    expect(plan.overLimit).toBe(3);
  });

  it('never lets an oversized file take a slot', () => {
    const big = file('big', MAX_ATTACHMENT_BYTES + 1);
    const ok = file('ok');
    const plan = planAttachments([big, ok], MAX_ATTACHMENTS - 1);
    expect(plan).toEqual({ accepted: [ok], tooLarge: ['big'], overLimit: 0 });
  });

  it('handles a message that is already over the limit', () => {
    expect(planAttachments([file('a')], MAX_ATTACHMENTS + 3).overLimit).toBe(1);
  });
});

describe('skippedNotices', () => {
  it('says nothing when nothing was skipped', () => {
    expect(skippedNotices({ tooLarge: [], overLimit: 0 })).toEqual([]);
  });

  it('names a single oversized file, counts several', () => {
    expect(skippedNotices({ tooLarge: ['movie.mkv'], overLimit: 0 })).toEqual([
      'movie.mkv is over the 50 MB limit.',
    ]);
    expect(skippedNotices({ tooLarge: ['a', 'b'], overLimit: 0 })).toEqual([
      '2 files are over the 50 MB limit.',
    ]);
  });

  it('reports the count limit, folders and unreadable items', () => {
    expect(
      skippedNotices(
        { tooLarge: [], overLimit: 1 },
        { folders: 2, unreadable: 1 },
      ),
    ).toEqual([
      'A message holds 10 files; 1 file left out.',
      "Folders can't be attached; 2 folders skipped.",
      "1 item couldn't be read.",
    ]);
  });
});

describe('chatDropBlockReason', () => {
  const ok: ChatDropState = {
    maySend: true,
    mayAttach: true,
    keysAvailable: true,
    encryptionReady: true,
    historical: false,
  };

  it('allows a drop when the composer could attach', () => {
    expect(chatDropBlockReason(ok)).toBeNull();
  });

  it('explains each reason a drop is refused', () => {
    expect(chatDropBlockReason({ ...ok, maySend: false })).toMatch(
      /send messages/,
    );
    expect(chatDropBlockReason({ ...ok, mayAttach: false })).toMatch(
      /attach files/,
    );
    expect(chatDropBlockReason({ ...ok, keysAvailable: false })).toMatch(
      /encryption keys/,
    );
    expect(chatDropBlockReason({ ...ok, encryptionReady: false })).toMatch(
      /encryption keys/,
    );
    expect(chatDropBlockReason({ ...ok, historical: true })).toMatch(/present/);
  });

  it('puts a read-only channel ahead of the attach permission', () => {
    expect(
      chatDropBlockReason({ ...ok, maySend: false, mayAttach: false }),
    ).toMatch(/send messages/);
  });
});

describe('chatDropLabel', () => {
  it('names the channel or the DM', () => {
    expect(chatDropLabel({ channelName: 'general' })).toBe(
      'Drop to attach to #general',
    );
    expect(chatDropLabel({ dmName: 'bob' })).toBe(
      'Drop to attach to your chat with bob',
    );
    expect(chatDropLabel({})).toBe('Drop to attach');
  });
});

describe('pastedFiles', () => {
  it('attaches a pasted screenshot', () => {
    const shot = file('image.png');
    expect(pastedFiles({ types: ['Files'], items: [fileItem(shot)] })).toEqual([
      shot,
    ]);
  });

  it('attaches files copied in a file manager, beside their names as text', () => {
    const a = file('a.pdf');
    expect(
      pastedFiles({
        types: ['text/plain', 'Files'],
        items: [stringItem, fileItem(a)],
      }),
    ).toEqual([a]);
  });

  it('keeps rich text as text, even with a picture of it', () => {
    expect(
      pastedFiles({
        types: ['text/plain', 'text/html', 'Files'],
        items: [stringItem, stringItem, fileItem(file('image.png'))],
      }),
    ).toEqual([]);
  });

  it('finds nothing in plain text', () => {
    expect(pastedFiles({ types: ['text/plain'], items: [stringItem] })).toEqual(
      [],
    );
    expect(pastedFiles(null)).toEqual([]);
  });
});
