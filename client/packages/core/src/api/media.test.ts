import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mock the ConnectRPC media client
// ---------------------------------------------------------------------------
const mockMediaClient: Record<string, ReturnType<typeof vi.fn>> = {
  createUpload: vi.fn(),
  completeUpload: vi.fn(),
  getDownloadURL: vi.fn(),
};

vi.mock('@connectrpc/connect', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createClient: vi.fn(() => mockMediaClient),
  };
});

vi.mock('./client.ts', () => ({
  transport: {},
}));

// Run queued media tasks straight away, recording the options they were
// queued with.
const mockEnqueueMedia = vi.fn((fn: () => Promise<unknown>, _opts?: unknown) =>
  fn(),
);
vi.mock('./media-queue.ts', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  enqueueMedia: (fn: () => Promise<unknown>, opts?: unknown) =>
    mockEnqueueMedia(fn, opts),
}));

beforeEach(async () => {
  vi.clearAllMocks();
  // Download URLs are remembered for reuse; each test starts without any.
  const { clearDownloadURLs } = await import('./media.ts');
  clearDownloadURLs();
});

// ---------------------------------------------------------------------------
// createUpload
// ---------------------------------------------------------------------------
describe('createUpload', () => {
  it('returns uploadId and uploadUrl', async () => {
    const { createUpload } = await import('./media.ts');
    mockMediaClient.createUpload.mockResolvedValue({
      uploadId: 'up1',
      uploadUrl: 'https://s3.example.com/up1',
    });

    const result = await createUpload('file.png', 'image/png', 1024, 0);
    expect(result.uploadId).toBe('up1');
    expect(result.uploadUrl).toBe('https://s3.example.com/up1');
  });
});

// ---------------------------------------------------------------------------
// completeUpload
// ---------------------------------------------------------------------------
describe('completeUpload', () => {
  it('returns attachment details', async () => {
    const { completeUpload } = await import('./media.ts');
    mockMediaClient.completeUpload.mockResolvedValue({
      attachmentId: 'att1',
      url: '/media/att1',
      hasThumbnail: true,
      width: 800,
      height: 600,
      microThumbnail: new Uint8Array([1, 2, 3]),
    });

    const result = await completeUpload('up1');
    expect(result.attachmentId).toBe('att1');
    expect(result.url).toBe('/media/att1');
    expect(result.hasThumbnail).toBe(true);
    expect(result.width).toBe(800);
    expect(result.height).toBe(600);
    expect(result.microThumbnail).toEqual(new Uint8Array([1, 2, 3]));
  });
});

// ---------------------------------------------------------------------------
// getDownloadURL
// ---------------------------------------------------------------------------
describe('getDownloadURL', () => {
  it('reuses a URL it was given for the same object and variant', async () => {
    const { getDownloadURL } = await import('./media.ts');
    mockMediaClient.getDownloadURL
      .mockResolvedValueOnce({ url: '/full-1' })
      .mockResolvedValueOnce({ url: '/thumb-1' });
    const a = await getDownloadURL('att1');
    const b = await getDownloadURL('att1');
    const t = await getDownloadURL('att1', true);
    expect(a).toBe(b);
    expect(t).not.toBe(a);
    expect(mockMediaClient.getDownloadURL).toHaveBeenCalledTimes(2);
  });

  it('forgets URLs on clearDownloadURLs', async () => {
    const { getDownloadURL, clearDownloadURLs } = await import('./media.ts');
    mockMediaClient.getDownloadURL.mockResolvedValue({ url: '/full' });
    await getDownloadURL('att1');
    clearDownloadURLs();
    await getDownloadURL('att1');
    expect(mockMediaClient.getDownloadURL).toHaveBeenCalledTimes(2);
  });

  it('returns the URL', async () => {
    const { getDownloadURL } = await import('./media.ts');
    mockMediaClient.getDownloadURL.mockResolvedValue({
      url: 'https://cdn.example.com/file.png',
    });

    const url = await getDownloadURL('att1');
    expect(url).toBe('https://cdn.example.com/file.png');
  });

  it('passes thumbnail flag', async () => {
    const { getDownloadURL } = await import('./media.ts');
    mockMediaClient.getDownloadURL.mockResolvedValue({ url: '/thumb' });

    await getDownloadURL('att1', true);
    expect(mockMediaClient.getDownloadURL).toHaveBeenCalledWith(
      { attachmentId: 'att1', thumbnail: true },
      { signal: undefined },
    );
  });

  it('passes the abort signal to the RPC', async () => {
    const { getDownloadURL } = await import('./media.ts');
    mockMediaClient.getDownloadURL.mockResolvedValue({ url: '/thumb' });
    const controller = new AbortController();

    await getDownloadURL('att1', true, controller.signal);
    expect(mockMediaClient.getDownloadURL).toHaveBeenCalledWith(
      { attachmentId: 'att1', thumbnail: true },
      { signal: controller.signal },
    );
  });
});

// ---------------------------------------------------------------------------
// fetchEncryptedMedia
// ---------------------------------------------------------------------------
describe('fetchEncryptedMedia', () => {
  it('queues at the given priority and passes the signal through', async () => {
    const { fetchEncryptedMedia } = await import('./media.ts');
    mockMediaClient.getDownloadURL.mockResolvedValue({
      url: 'https://cdn.example.com/thumb.enc',
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'application/octet-stream' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    try {
      const bytes = await fetchEncryptedMedia('att1', true, {
        priority: 2,
        signal: controller.signal,
      });
      expect(Array.from(bytes)).toEqual([1, 2, 3]);
      expect(mockEnqueueMedia).toHaveBeenCalledWith(expect.any(Function), {
        key: 'att1:thumb',
        priority: 2,
        signal: controller.signal,
      });
      expect(mockMediaClient.getDownloadURL).toHaveBeenCalledWith(
        { attachmentId: 'att1', thumbnail: true },
        { signal: controller.signal },
      );
      expect(fetchMock).toHaveBeenCalledWith(
        'https://cdn.example.com/thumb.enc',
        { signal: controller.signal },
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ---------------------------------------------------------------------------
// getMediaURL (synchronous helper)
// ---------------------------------------------------------------------------
describe('getMediaURL', () => {
  it('returns media path', async () => {
    const { getMediaURL } = await import('./media.ts');
    expect(getMediaURL('att1')).toBe('/media/att1');
  });

  it('returns thumbnail path', async () => {
    const { getMediaURL } = await import('./media.ts');
    expect(getMediaURL('att1', true)).toBe('/media/att1/thumb');
  });
});

// ---------------------------------------------------------------------------
// getGitHubAvatarURL (synchronous helper)
// ---------------------------------------------------------------------------
describe('getGitHubAvatarURL', () => {
  it('builds the media path from a numeric ID', async () => {
    const { getGitHubAvatarURL } = await import('./media.ts');
    expect(getGitHubAvatarURL(583231)).toBe('/media/ext/github-avatar/583231');
    expect(getGitHubAvatarURL('21031067')).toBe(
      '/media/ext/github-avatar/21031067',
    );
  });

  it('rejects anything that is not a positive decimal ID', async () => {
    const { getGitHubAvatarURL } = await import('./media.ts');
    for (const bad of [
      undefined,
      null,
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 2,
      '',
      '0',
      '01',
      '1a',
      '../1',
      '1/2',
      'https://avatars.githubusercontent.com/u/1',
      '1234567890123',
      {},
    ]) {
      expect(getGitHubAvatarURL(bad)).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// getWebhookImageURL (synchronous helper)
// ---------------------------------------------------------------------------
describe('getWebhookImageURL', () => {
  const signed = `/media/ext/image/${'Ab-_'.repeat(10)}xyz/aHR0cHM6Ly9hLnRlc3Q`;

  it('resolves uploaded and signed images to the media service', async () => {
    const { getWebhookImageURL } = await import('./media.ts');
    expect(getWebhookImageURL(signed)).toBe(signed);
    expect(getWebhookImageURL('/media/01M9SFKA4QEKTG3N2JNBC58VM3')).toBe(
      '/media/01M9SFKA4QEKTG3N2JNBC58VM3/thumb',
    );
  });

  it('never returns a URL outside the media service', async () => {
    const { getWebhookImageURL } = await import('./media.ts');
    for (const bad of [
      undefined,
      null,
      {},
      '',
      'https://tracker.test/a.png',
      '//tracker.test/a.png',
      '/media//tracker.test/a.png',
      '/media/ext/image/short/aHR0',
      `${signed}/../../../x`,
      `${signed}?token=1`,
      `https://tracker.test${signed}`,
      `@tracker.test${signed}`,
      'data:image/png;base64,AAAA',
    ]) {
      expect(getWebhookImageURL(bad)).toBeUndefined();
    }
  });
});
