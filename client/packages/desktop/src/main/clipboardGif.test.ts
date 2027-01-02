import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown) => unknown>(),
  lookup: vi.fn(),
  request: vi.fn(),
}));

vi.mock('node:dns/promises', () => ({ lookup: mocks.lookup }));
vi.mock('electron', () => ({
  clipboard: {
    read: async () => [
      {
        types: ['text/html'],
        getType: async () =>
          new Blob(['<img src="https://media.example.com/cat.gif">']),
      },
    ],
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  net: { request: mocks.request },
}));

const frame = {};
const win = { isDestroyed: () => false, webContents: { mainFrame: frame } };

beforeEach(async () => {
  vi.useFakeTimers();
  const { registerClipboardGif } = await import('./clipboardGif.js');
  registerClipboardGif(win as never);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('clipboard:original-gif', () => {
  it('gives up within the 5s deadline when DNS never answers', async () => {
    mocks.lookup.mockReturnValue(new Promise(() => {}));
    let result: unknown = 'pending';
    void Promise.resolve(
      mocks.handlers.get('clipboard:original-gif')?.({ senderFrame: frame }),
    ).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
