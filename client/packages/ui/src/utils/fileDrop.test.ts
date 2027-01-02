import { describe, expect, it } from 'vitest';
import {
  type ChatDropState,
  chatDropBlockReason,
  chatDropLabel,
  type DropItemLike,
  extractDroppedFiles,
  gifFileName,
  isExternalFileDrag,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  type PasteDataLike,
  pastedFiles,
  planAttachments,
  preferOriginalGif,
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
  // Tags out, entities left: enough to tell words from a bare <img>.
  const htmlText = (html: string) => html.replace(/<[^>]*>/g, '');

  /** A clipboard with `strings` by type and `files`, as a paste event has it. */
  function clipboard(
    strings: Record<string, string>,
    files: File[] = [],
  ): PasteDataLike {
    const types = Object.keys(strings);
    if (files.length > 0) types.push('Files');
    return {
      types,
      items: [
        ...Object.keys(strings).map(() => stringItem),
        ...files.map((f) => fileItem(f)),
      ],
      getData: (format) => strings[format] ?? '',
    };
  }

  it('attaches a pasted screenshot', () => {
    const shot = file('image.png');
    expect(pastedFiles(clipboard({}, [shot]), htmlText)).toEqual([shot]);
  });

  it('attaches files copied in a file manager, beside their names as text', () => {
    const a = file('a.pdf');
    expect(
      pastedFiles(clipboard({ 'text/plain': 'a.pdf' }, [a]), htmlText),
    ).toEqual([a]);
  });

  it('attaches several files copied at once', () => {
    const files = [file('a.png'), file('b.webp'), file('c.gif')];
    expect(pastedFiles(clipboard({}, files), htmlText)).toEqual(files);
  });

  // What Chromium's Copy Image (Chrome, Edge, Electron apps such as this
  // one, Slack and Discord) puts on the clipboard, for a WebP as for any
  // image: an <img> as HTML and the image as a PNG, no text/plain.
  it('attaches an image copied in Chromium', () => {
    const png = file('image.png');
    const data = clipboard(
      {
        'text/html':
          '<meta charset=\'utf-8\'><img src="https://example.com/cat.webp"/>',
      },
      [png],
    );
    expect(pastedFiles(data, htmlText)).toEqual([png]);
  });

  // A browser that adds the image's address as text/plain (not captured
  // here; Firefox may).
  it('attaches an image copied with its URL as text, not the URL', () => {
    const png = file('image.png');
    const data = clipboard(
      {
        'text/html': '<img src="https://example.com/cat.webp" alt="">',
        'text/plain': 'https://example.com/cat.webp',
      },
      [png],
    );
    expect(pastedFiles(data, htmlText)).toEqual([png]);
  });

  it('keeps rich text as text, even with a picture of it', () => {
    const data = clipboard(
      {
        'text/plain': 'Q3 totals',
        'text/html': '<table><tr><td>Q3 totals</td></tr></table>',
      },
      [file('image.png')],
    );
    expect(pastedFiles(data, htmlText)).toEqual([]);
  });

  it('finds nothing in plain text', () => {
    expect(pastedFiles(clipboard({ 'text/plain': 'hi' }), htmlText)).toEqual(
      [],
    );
    expect(pastedFiles(null, htmlText)).toEqual([]);
  });
});

describe('preferOriginalGif', () => {
  const png = new File(['png'], 'image.png', { type: 'image/png' });
  const html = `<meta charset='utf-8'><img src="https://media.example.com/cat.gif"/>`;
  // A real two-frame GIF.
  const animated = Uint8Array.from(
    atob(
      'R0lGODlhIAAgAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAIAAgAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAgAAAAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAAP8AAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQA7',
    ),
    (c) => c.charCodeAt(0),
  );
  const gif = {
    url: 'https://media.example.com/a/dancing%20cat.gif',
    bytes: animated,
  };

  it('swaps a copied GIF’s still PNG for the original', async () => {
    const fetch = preferOriginalGif([png], html, async () => gif);
    if (typeof fetch !== 'function') throw new Error('expected a fetch');
    const out = await fetch();
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('dancing cat.gif');
    expect(out[0].type).toBe('image/gif');
    expect(new Uint8Array(await out[0].arrayBuffer())).toEqual(animated);
  });

  it('keeps the still image when the GIF can’t be had or isn’t worth it', async () => {
    const still = { ...gif, bytes: animated.subarray(0, 60) };
    for (const fetchGif of [
      async () => null,
      () => Promise.reject(new Error('offline')),
      // A one-frame GIF is no better than the PNG.
      async () => still,
    ]) {
      const fetch = preferOriginalGif([png], html, fetchGif);
      if (typeof fetch !== 'function') throw new Error('expected a fetch');
      expect(await fetch()).toEqual([png]);
    }
  });

  it('asks for nothing unless it is one PNG beside an <img> of a .gif', () => {
    let asked = 0;
    const fetchGif = async () => {
      asked++;
      return gif;
    };
    const jpeg = new File(['j'], 'a.jpg', { type: 'image/jpeg' });
    expect(preferOriginalGif([png], html, undefined)).toEqual([png]);
    expect(preferOriginalGif([jpeg], html, fetchGif)).toEqual([jpeg]);
    expect(preferOriginalGif([png, png], html, fetchGif)).toEqual([png, png]);
    expect(
      preferOriginalGif([png], '<img src="https://e.com/a.webp">', fetchGif),
    ).toEqual([png]);
    expect(preferOriginalGif([png], '', fetchGif)).toEqual([png]);
    expect(asked).toBe(0);
  });
});

describe('gifFileName', () => {
  it('uses the URL’s last path segment, made safe', () => {
    expect(gifFileName('https://e.com/media/abc/giphy.gif')).toBe('giphy.gif');
    expect(gifFileName('https://e.com/a/%2e%2e%2Fx.gif')).toBe('..x.gif');
    expect(gifFileName('https://e.com/a/%E0%A4%A.gif')).toBe('%E0%A4%A.gif');
    expect(gifFileName('https://e.com/.gif')).toBe('.gif');
  });
});
