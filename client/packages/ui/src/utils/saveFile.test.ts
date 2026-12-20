import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  platform: 'android',
  /** path -> bytes, keyed `${directory}/${path}` */
  files: new Map<string, Uint8Array>(),
  /** Directories that refuse writes */
  readOnly: new Set<string>(),
  writes: 0,
  failWriteNumber: 0,
  share: vi.fn(),
}));

const core = vi.hoisted(() => ({
  fetchEncryptedMedia: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@meza/core', async () => {
  const platform = await import('../../../core/src/utils/platform.ts');
  const safeText = await import('../../../core/src/utils/safeText.ts');
  return {
    isCapacitor: platform.isCapacitor,
    stripInvisibleControls: safeText.stripInvisibleControls,
    fetchEncryptedMedia: core.fetchEncryptedMedia,
    unwrapFileKey: async () => new Uint8Array(32),
    decryptFile: async (_key: Uint8Array, bytes: Uint8Array) => bytes,
    getMediaURL: (id: string) => `/media/${id}`,
    useToastStore: { getState: () => ({ addToast: core.addToast }) },
    decryptSpaceAttachment: async () => new Blob(['space bytes']),
    describeSpaceError: (err: unknown) => String(err),
    namesForDangerCheck: (...names: string[]) => names,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => native.platform },
}));

vi.mock('@capacitor/filesystem', () => {
  const key = (o: { path: string; directory: string }) =>
    `${o.directory}/${o.path}`;
  const decode = (data: string) =>
    Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const write = (o: { path: string; directory: string }) => {
    native.writes++;
    if (native.readOnly.has(o.directory)) throw new Error('not allowed');
    if (native.writes === native.failWriteNumber) throw new Error('disk full');
    return { uri: `file:///${encodeURI(key(o))}` };
  };
  return {
    Directory: { Cache: 'CACHE', ExternalStorage: 'EXTERNAL_STORAGE' },
    Filesystem: {
      stat: async (o: { path: string; directory: string }) => {
        if (!native.files.has(key(o))) throw new Error('does not exist');
        return {};
      },
      writeFile: async (o: {
        path: string;
        directory: string;
        data: string;
      }) => {
        const result = write(o);
        native.files.set(key(o), decode(o.data));
        return result;
      },
      appendFile: async (o: {
        path: string;
        directory: string;
        data: string;
      }) => {
        write(o);
        const before = native.files.get(key(o)) ?? new Uint8Array();
        native.files.set(
          key(o),
          new Uint8Array([...before, ...decode(o.data)]),
        );
      },
      deleteFile: async (o: { path: string; directory: string }) => {
        if (!native.files.delete(key(o))) throw new Error('does not exist');
      },
      rmdir: async (o: { path: string; directory: string }) => {
        for (const k of native.files.keys())
          if (k.startsWith(`${key(o)}/`)) native.files.delete(k);
      },
    },
  };
});

vi.mock('@capacitor/share', () => ({ Share: { share: native.share } }));

import { downloadSpaceFile } from '../components/spaces/spaceDownload.ts';
import type { ViewerAttachment } from '../stores/imageViewer.ts';
import { downloadAttachment } from './attachmentFile.ts';

const bytes = new TextEncoder().encode('hello');
const attachment = (filename: string, encrypted = true) =>
  ({
    id: 'a1',
    filename,
    encryptedKey: encrypted ? new Uint8Array(8) : new Uint8Array(),
  }) as unknown as ViewerAttachment;

const anchor = { href: '', download: '', click: vi.fn() };
const open = vi.fn();
const text = (path: string) => new TextDecoder().decode(native.files.get(path));

function onPlatform(platform: 'web' | 'ios' | 'android') {
  native.platform = platform;
  vi.stubGlobal('window', {
    open,
    Capacitor: { isNativePlatform: () => platform !== 'web' },
  });
}

beforeEach(() => {
  native.files.clear();
  native.readOnly.clear();
  native.writes = 0;
  native.failWriteNumber = 0;
  native.share.mockReset().mockResolvedValue({ activityType: 'x' });
  core.addToast.mockReset();
  core.fetchEncryptedMedia.mockReset().mockResolvedValue(bytes);
  anchor.click.mockReset();
  open.mockReset();
  vi.stubGlobal('document', { createElement: () => anchor });
  // Node has no FileReader.
  vi.stubGlobal(
    'FileReader',
    class {
      result = '';
      onload: () => void = () => {};
      readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then((b) => {
          const binary = Array.from(new Uint8Array(b), (c) =>
            String.fromCharCode(c),
          ).join('');
          // As Chrome does: an empty blob has no comma at all.
          this.result = binary ? `data:;base64,${btoa(binary)}` : 'data:';
          this.onload();
        });
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('downloads on the web and desktop', () => {
  it('clicks a download link and leaves the native plugins alone', async () => {
    onPlatform('web');
    downloadAttachment('c1', attachment('notes.txt'));
    await vi.waitFor(() => expect(anchor.click).toHaveBeenCalledOnce());
    expect(anchor.download).toBe('notes.txt');
    expect(native.writes).toBe(0);
    expect(native.share).not.toHaveBeenCalled();
  });

  it('opens an unencrypted attachment by URL', async () => {
    onPlatform('web');
    downloadAttachment('c1', attachment('notes.txt', false));
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  });
});

describe('downloads on Android', () => {
  beforeEach(() => onPlatform('android'));

  it('writes a chat attachment to Downloads and says so', async () => {
    downloadAttachment('c1', attachment('notes.txt'));
    await vi.waitFor(() =>
      expect(core.addToast).toHaveBeenCalledWith(
        'Saved notes.txt to Downloads.',
        'info',
      ),
    );
    expect(text('EXTERNAL_STORAGE/Download/notes.txt')).toBe('hello');
    expect(anchor.click).not.toHaveBeenCalled();
    expect(native.share).not.toHaveBeenCalled();
  });

  it('writes a Space file to Downloads', async () => {
    downloadSpaceFile({
      channelId: 'c1',
      attachment: attachment('x.txt') as never,
      name: 'plan.txt',
      onError: vi.fn(),
    });
    await vi.waitFor(() =>
      expect(text('EXTERNAL_STORAGE/Download/plan.txt')).toBe('space bytes'),
    );
  });

  it('saves an unencrypted attachment instead of opening its URL', async () => {
    downloadAttachment('c1', attachment('notes.txt', false));
    await vi.waitFor(() =>
      expect(text('EXTERNAL_STORAGE/Download/notes.txt')).toBe('hello'),
    );
    expect(open).not.toHaveBeenCalled();
  });

  it('numbers a name that is taken, also for two downloads at once', async () => {
    downloadAttachment('c1', attachment('a.b.txt'));
    downloadAttachment('c1', attachment('a.b.txt'));
    await vi.waitFor(() => expect(core.addToast).toHaveBeenCalledTimes(2));
    expect([...native.files.keys()]).toEqual([
      'EXTERNAL_STORAGE/Download/a.b.txt',
      'EXTERNAL_STORAGE/Download/a.b (1).txt',
    ]);
  });

  it('writes a file larger than one chunk whole', async () => {
    const big = new Uint8Array(2_000_000).map((_, i) => i % 251);
    core.fetchEncryptedMedia.mockResolvedValue(big);
    downloadAttachment('c1', attachment('big.dat'));
    await vi.waitFor(() => expect(core.addToast).toHaveBeenCalled(), 5000);
    const saved = native.files.get('EXTERNAL_STORAGE/Download/big.dat');
    expect(saved?.length).toBe(big.length);
    expect(saved?.every((b, i) => b === big[i])).toBe(true);
    expect(native.writes).toBeGreaterThan(1);
  });

  it('saves an empty file as empty', async () => {
    core.fetchEncryptedMedia.mockResolvedValue(new Uint8Array());
    downloadAttachment('c1', attachment('empty.txt'));
    await vi.waitFor(() => expect(core.addToast).toHaveBeenCalled());
    expect(
      native.files.get('EXTERNAL_STORAGE/Download/empty.txt')?.length,
    ).toBe(0);
  });

  it('offers the share sheet where Downloads is not writable', async () => {
    native.readOnly.add('EXTERNAL_STORAGE');
    downloadAttachment('c1', attachment('notes.txt'));
    await vi.waitFor(() => expect(native.share).toHaveBeenCalledOnce());
    expect([...native.files.keys()][0]).toMatch(
      /^CACHE\/downloads\/[^/]+\/notes\.txt$/,
    );
  });

  it('never leaves half a file in Downloads', async () => {
    core.fetchEncryptedMedia.mockResolvedValue(new Uint8Array(2_000_000));
    native.failWriteNumber = 2;
    downloadAttachment('c1', attachment('big.dat'));
    await vi.waitFor(() => expect(native.share).toHaveBeenCalledOnce());
    expect(native.files.has('EXTERNAL_STORAGE/Download/big.dat')).toBe(false);
  });

  it('keeps a hostile name inside Downloads', async () => {
    downloadAttachment('c1', attachment('../../data/evil\u202e?.txt'));
    await vi.waitFor(() => expect(native.files.size).toBe(1));
    expect([...native.files.keys()][0]).toBe(
      'EXTERNAL_STORAGE/Download/_.._data_evil_.txt',
    );
  });
});

describe('downloads on iOS', () => {
  beforeEach(() => onPlatform('ios'));

  it('offers the decrypted file in the share sheet, then deletes it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    downloadAttachment('c1', attachment('my notes.txt'));
    await vi.waitFor(() => expect(native.share).toHaveBeenCalledOnce());
    expect(native.share.mock.calls[0][0].files).toEqual([
      expect.stringMatching(
        /^file:\/\/\/CACHE\/downloads\/[^/]+\/my%20notes\.txt$/,
      ),
    ]);
    // The app that received it may still be reading.
    expect(native.files.size).toBe(1);
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.runAllTimersAsync();
    expect(native.files.size).toBe(0);
    expect(core.addToast).not.toHaveBeenCalled();
  });

  it('deletes the file at once, quietly, when the sheet is dismissed', async () => {
    native.share.mockRejectedValue(new Error('Share canceled'));
    downloadAttachment('c1', attachment('notes.txt'));
    await vi.waitFor(() => expect(native.share).toHaveBeenCalled());
    await vi.waitFor(() => expect(native.files.size).toBe(0));
    expect(core.addToast).not.toHaveBeenCalled();
  });

  it('reports any other failure and leaves nothing behind', async () => {
    native.share.mockRejectedValue(new Error('Error sharing item'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    downloadAttachment('c1', attachment('notes.txt'));
    await vi.waitFor(() =>
      expect(core.addToast).toHaveBeenCalledWith(
        "Couldn't download notes.txt.",
        'error',
      ),
    );
    expect(native.files.size).toBe(0);
  });

  it('clears what an earlier run left behind', async () => {
    native.files.set('CACHE/downloads/old/secret.txt', bytes);
    const { clearSavedFileCache } = await import('./saveFile.ts');
    await clearSavedFileCache();
    expect(native.files.size).toBe(0);
  });
});
