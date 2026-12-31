import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateIdentityKeypair } from './primitives.ts';

// Mock API module
vi.mock('../api/keys.ts', () => ({
  getKeyEnvelopes: vi.fn(),
  storeKeyEnvelopes: vi.fn(),
  rotateChannelKeyRpc: vi.fn(),
}));

// Mock storage module
vi.mock('./storage.ts', () => ({
  storeChannelKeys: vi.fn(),
  loadChannelKeys: vi.fn().mockResolvedValue(null),
}));

const { clearChannelKeyCache, createChannelKey, initChannelKeys } =
  await import('./channel-keys.ts');

// Mock session module to return the identity
const alice = generateIdentityKeypair();
const bob = generateIdentityKeypair();

vi.mock('./session.ts', () => ({
  getIdentity: vi.fn(() => alice),
}));

const {
  buildSpaceShareContent,
  buildEditedContent,
  buildMessageContent,
  canEditContent,
  decodeMicroThumb,
  MAX_MICRO_THUMB_BYTES,
  decryptMessage,
  encryptMessage,
  parseMessageContent,
} = await import('./messages.ts');

const { getIdentity } = await import('./session.ts');

beforeEach(() => {
  vi.clearAllMocks();
  clearChannelKeyCache();
  const masterKey = new Uint8Array(32);
  crypto.getRandomValues(masterKey);
  initChannelKeys(alice, 'unit', async () => ({
    key: masterKey,
    wrapped: 'fixture',
  }));
});

/** Content in the V1 JSON format, as any client might write it. */
const v1 = (json: unknown) =>
  Uint8Array.of(1, ...new TextEncoder().encode(JSON.stringify(json)));

describe('encryptMessage', () => {
  it('encrypts content with sign-then-encrypt', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');
    const content = new TextEncoder().encode('Hello, world!');

    const result = await encryptMessage('01HZXK5M8E3J6Q9P2RVTYWN4AB', content);

    expect(result.keyVersion).toBe(1);
    expect(result.data).toBeInstanceOf(Uint8Array);
    // data = nonce(12) + ciphertext(signature(64) + content + auth_tag(16))
    expect(result.data.length).toBeGreaterThan(12 + 64 + content.length);
  });

  it('throws when no channel key exists', async () => {
    const content = new TextEncoder().encode('test');
    await expect(
      encryptMessage('01HZXK5M8E3J6Q9P2RVTYWN4ZZ', content),
    ).rejects.toThrow('No channel key available');
  });
});

describe('decryptMessage', () => {
  it('decrypts with verify-then-return', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');
    const content = new TextEncoder().encode('Hello, secure world!');

    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      content,
    );
    const decrypted = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      encrypted.keyVersion,
      encrypted.data,
      alice.publicKey,
    );

    expect(decrypted).toEqual(content);
  });

  it('decrypts empty content', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');
    const content = new Uint8Array(0);

    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      content,
    );
    const decrypted = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      encrypted.keyVersion,
      encrypted.data,
      alice.publicKey,
    );

    expect(decrypted).toEqual(content);
  });

  it('decrypts large content', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');
    const content = new Uint8Array(10000);
    crypto.getRandomValues(content);

    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      content,
    );
    const decrypted = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      encrypted.keyVersion,
      encrypted.data,
      alice.publicKey,
    );

    expect(decrypted).toEqual(content);
  });
});

describe('encrypt/decrypt round-trip', () => {
  it('works with multiple messages on the same channel', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');

    const messages = [
      'First message',
      'Second message',
      'Third message with unicode: ',
    ].map((s) => new TextEncoder().encode(s));

    for (const content of messages) {
      const encrypted = await encryptMessage(
        '01HZXK5M8E3J6Q9P2RVTYWN4AB',
        content,
      );
      const decrypted = await decryptMessage(
        '01HZXK5M8E3J6Q9P2RVTYWN4AB',
        encrypted.keyVersion,
        encrypted.data,
        alice.publicKey,
      );
      expect(decrypted).toEqual(content);
    }
  });

  it('produces different ciphertext for the same plaintext', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');
    const content = new TextEncoder().encode('same message');

    const enc1 = await encryptMessage('01HZXK5M8E3J6Q9P2RVTYWN4AB', content);
    const enc2 = await encryptMessage('01HZXK5M8E3J6Q9P2RVTYWN4AB', content);

    // Different nonces → different ciphertext
    expect(enc1.data).not.toEqual(enc2.data);

    // Both decrypt to the same content
    const dec1 = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      enc1.keyVersion,
      enc1.data,
      alice.publicKey,
    );
    const dec2 = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      enc2.keyVersion,
      enc2.data,
      alice.publicKey,
    );
    expect(dec1).toEqual(content);
    expect(dec2).toEqual(content);
  });
});

describe('signature verification', () => {
  it('rejects message with wrong sender public key', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');
    const content = new TextEncoder().encode('authenticated message');

    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      content,
    );

    // Try to decrypt with Bob's public key instead of Alice's
    await expect(
      decryptMessage(
        '01HZXK5M8E3J6Q9P2RVTYWN4AB',
        encrypted.keyVersion,
        encrypted.data,
        bob.publicKey,
      ),
    ).rejects.toThrow('signature verification failed');
  });

  it('rejects tampered ciphertext', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');
    const content = new TextEncoder().encode('tamper test');

    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      content,
    );

    // Tamper with the ciphertext (after the nonce)
    const tampered = new Uint8Array(encrypted.data);
    tampered[20] ^= 0xff;

    // Should fail decryption (GCM auth tag mismatch)
    await expect(
      decryptMessage(
        '01HZXK5M8E3J6Q9P2RVTYWN4AB',
        encrypted.keyVersion,
        tampered,
        alice.publicKey,
      ),
    ).rejects.toThrow();
  });
});

describe('cross-user encryption', () => {
  it('messages encrypted by alice are decryptable with alice pubkey', async () => {
    // Set up alice's channel key cache
    clearChannelKeyCache();
    const masterKey = new Uint8Array(32);
    crypto.getRandomValues(masterKey);
    initChannelKeys(alice, 'unit', async () => ({
      key: masterKey,
      wrapped: 'fixture',
    }));
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AC');

    const content = new TextEncoder().encode('From Alice');
    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AC',
      content,
    );

    // Decrypt using Alice's public key (since Alice signed it)
    const decrypted = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AC',
      encrypted.keyVersion,
      encrypted.data,
      alice.publicKey,
    );
    expect(new TextDecoder().decode(decrypted)).toBe('From Alice');
  });
});

describe('signature verification edge cases', () => {
  it('rejects empty ciphertext', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');

    await expect(
      decryptMessage(
        '01HZXK5M8E3J6Q9P2RVTYWN4AB',
        1,
        new Uint8Array(0),
        alice.publicKey,
      ),
    ).rejects.toThrow();
  });
});

describe('parseMessageContent', () => {
  it('reads content without valid text as empty', () => {
    for (const json of ['{"a":{}}', '{"t":{"x":1}}']) {
      const content = new TextEncoder().encode(`\u0001${json}`);
      expect(parseMessageContent(content).text).toBe('');
    }
  });
});

describe('buildMessageContent', () => {
  it('builds text-only content with V1 format', () => {
    const content = buildMessageContent('hello');
    expect(content[0]).toBe(0x01);

    const json = JSON.parse(new TextDecoder().decode(content.subarray(1)));
    expect(json.t).toBe('hello');
    expect(json.a).toBeUndefined();
  });

  it('builds content with attachment metadata', () => {
    const microThumb = new Uint8Array([1, 2, 3, 4]);
    const attachments = new Map([
      [
        'att-1',
        {
          microThumb,
          filename: 'photo.jpg',
          contentType: 'image/jpeg',
        },
      ],
    ]);

    const content = buildMessageContent('check this out', attachments);
    expect(content[0]).toBe(0x01);

    const json = JSON.parse(new TextDecoder().decode(content.subarray(1)));
    expect(json.t).toBe('check this out');
    expect(json.a['att-1'].fn).toBe('photo.jpg');
    expect(json.a['att-1'].ct).toBe('image/jpeg');
    expect(json.a['att-1'].mt).toBeTruthy();
  });

  it('handles empty text with attachments', () => {
    const attachments = new Map([
      [
        'att-1',
        {
          microThumb: new Uint8Array([1]),
          filename: 'file.pdf',
          contentType: 'application/pdf',
        },
      ],
    ]);

    const content = buildMessageContent('', attachments);
    const json = JSON.parse(new TextDecoder().decode(content.subarray(1)));
    expect(json.t).toBe('');
    expect(json.a['att-1']).toBeDefined();
  });

  it('says whether an image animates, and round-trips it', () => {
    const meta = (contentType: string, animated?: boolean) => ({
      microThumb: new Uint8Array([1]),
      filename: 'x',
      contentType,
      animated,
    });
    const content = buildMessageContent(
      '',
      new Map([
        ['gif', meta('image/gif', true)],
        ['png', meta('image/png', false)],
        ['pdf', meta('application/pdf')],
      ]),
    );
    const json = JSON.parse(new TextDecoder().decode(content.subarray(1)));
    expect(json.a.gif.an).toBe(1);
    expect(json.a.png.an).toBe(0);
    expect('an' in json.a.pdf).toBe(false);

    const parsed = parseMessageContent(content).attachmentMeta;
    expect(parsed?.get('gif')?.animated).toBe(true);
    expect(parsed?.get('png')?.animated).toBe(false);
    expect(parsed?.get('pdf')?.animated).toBeUndefined();
  });

  it('reads an unknown "an" as not saying', () => {
    const content = new TextEncoder().encode(
      `\x01${JSON.stringify({ t: '', a: { x: { fn: 'a.gif', ct: 'image/gif', mt: '', an: 'yes' } } })}`,
    );
    expect(
      parseMessageContent(content).attachmentMeta?.get('x')?.animated,
    ).toBeUndefined();
  });

  it('omits "a" key when attachments map is empty', () => {
    const content = buildMessageContent('text only', new Map());
    const json = JSON.parse(new TextDecoder().decode(content.subarray(1)));
    expect(json.a).toBeUndefined();
  });
});

describe('decodeMicroThumb', () => {
  it('decodes a base64 micro-thumbnail', () => {
    expect(Array.from(decodeMicroThumb('AQID') ?? [])).toEqual([1, 2, 3]);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', { bytes: [1] }],
    ['empty', ''],
    ['not base64', '!!not base64!!'],
  ])('returns undefined for %s', (_label, mt) => {
    expect(decodeMicroThumb(mt)).toBeUndefined();
  });

  it('accepts the largest allowed size and rejects anything bigger', () => {
    const max = btoa('x'.repeat(MAX_MICRO_THUMB_BYTES));
    expect(decodeMicroThumb(max)).toHaveLength(MAX_MICRO_THUMB_BYTES);
    expect(
      decodeMicroThumb(btoa('x'.repeat(MAX_MICRO_THUMB_BYTES + 3))),
    ).toBeUndefined();
  });
});

describe('parseMessageContent', () => {
  it('parses V1 text-only content', () => {
    const content = buildMessageContent('hello world');
    const parsed = parseMessageContent(content);

    expect(parsed.text).toBe('hello world');
    expect(parsed.attachmentMeta).toBeUndefined();
  });

  it('parses V1 content with attachments', () => {
    const microThumb = new Uint8Array([10, 20, 30]);
    const attachments = new Map([
      [
        'att-1',
        {
          microThumb,
          filename: 'video.mp4',
          contentType: 'video/mp4',
        },
      ],
    ]);

    const content = buildMessageContent('watch this', attachments);
    const parsed = parseMessageContent(content);

    expect(parsed.text).toBe('watch this');
    expect(parsed.attachmentMeta).toBeDefined();
    expect(parsed.attachmentMeta?.get('att-1')).toEqual({
      filename: 'video.mp4',
      contentType: 'video/mp4',
      // The micro-thumbnail round-trips through base64
      microThumbnail: microThumb,
    });
  });

  it('parses legacy raw UTF-8 content', () => {
    const legacy = new TextEncoder().encode('old format message');
    const parsed = parseMessageContent(legacy);

    expect(parsed.text).toBe('old format message');
    expect(parsed.attachmentMeta).toBeUndefined();
  });

  it('handles empty content', () => {
    const parsed = parseMessageContent(new Uint8Array(0));
    expect(parsed.text).toBe('');
    expect(parsed.attachmentMeta).toBeUndefined();
  });

  it('handles unicode in legacy format', () => {
    const legacy = new TextEncoder().encode('emoji test: fire');
    const parsed = parseMessageContent(legacy);
    expect(parsed.text).toBe('emoji test: fire');
  });

  it('round-trips multiple attachments', () => {
    const attachments = new Map([
      [
        'att-1',
        {
          microThumb: new Uint8Array([1, 2]),
          filename: 'photo.jpg',
          contentType: 'image/jpeg',
        },
      ],
      [
        'att-2',
        {
          microThumb: new Uint8Array([3, 4]),
          filename: 'doc.pdf',
          contentType: 'application/pdf',
        },
      ],
    ]);

    const content = buildMessageContent('files attached', attachments);
    const parsed = parseMessageContent(content);

    expect(parsed.text).toBe('files attached');
    expect(parsed.attachmentMeta?.size).toBe(2);
    expect(parsed.attachmentMeta?.get('att-1')?.filename).toBe('photo.jpg');
    expect(parsed.attachmentMeta?.get('att-2')?.filename).toBe('doc.pdf');
  });

  it.each([
    ['missing', undefined],
    ['not a string', 42],
    ['not base64', '!!not base64!!'],
    ['oversized', 'A'.repeat(64 * 1024)],
  ])('leaves out a micro-thumbnail that is %s', (_label, mt) => {
    const parsed = parseMessageContent(
      v1({
        t: 'hi',
        a: { 'att-1': { mt, fn: 'photo.jpg', ct: 'image/jpeg' } },
      }),
    );
    expect(parsed.attachmentMeta?.get('att-1')).toEqual({
      filename: 'photo.jpg',
      contentType: 'image/jpeg',
      microThumbnail: undefined,
    });
  });

  it('leaves out a name or type that is not a non-empty string', () => {
    const parsed = parseMessageContent(
      v1({
        t: 'hi',
        a: { 'att-1': { fn: { x: 1 }, ct: '' }, 'att-2': 'nonsense' },
      }),
    );
    expect(parsed.attachmentMeta?.get('att-1')).toEqual({
      filename: undefined,
      contentType: undefined,
      microThumbnail: undefined,
    });
    expect(parsed.attachmentMeta?.has('att-2')).toBe(false);
  });

  it.each([
    ['an array', [1, 2]],
    ['a string', 'nope'],
    ['empty', {}],
  ])('has no attachment metadata when `a` is %s', (_label, a) => {
    expect(
      parseMessageContent(v1({ t: 'hi', a })).attachmentMeta,
    ).toBeUndefined();
  });
});

describe('buildMessageContent + encryptMessage round-trip', () => {
  it('encrypts and decrypts V1 JSON content', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');

    const content = buildMessageContent('hello with format');
    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      content,
    );
    const decrypted = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      encrypted.keyVersion,
      encrypted.data,
      alice.publicKey,
    );

    const parsed = parseMessageContent(decrypted);
    expect(parsed.text).toBe('hello with format');
  });

  it('encrypts and decrypts content with attachment metadata', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');

    const attachments = new Map([
      [
        'att-1',
        {
          microThumb: new Uint8Array([255, 128, 0]),
          filename: 'sunset.webp',
          contentType: 'image/webp',
        },
      ],
    ]);

    const content = buildMessageContent('beautiful sunset', attachments);
    const encrypted = await encryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      content,
    );
    const decrypted = await decryptMessage(
      '01HZXK5M8E3J6Q9P2RVTYWN4AB',
      encrypted.keyVersion,
      encrypted.data,
      alice.publicKey,
    );

    const parsed = parseMessageContent(decrypted);
    expect(parsed.text).toBe('beautiful sunset');
    expect(parsed.attachmentMeta?.get('att-1')).toEqual({
      filename: 'sunset.webp',
      contentType: 'image/webp',
      microThumbnail: new Uint8Array([255, 128, 0]),
    });
  });
});

describe('encryptMessage pre-session-ready', () => {
  it('throws when identity is null', async () => {
    createChannelKey('01HZXK5M8E3J6Q9P2RVTYWN4AB');

    vi.mocked(getIdentity).mockReturnValueOnce(null);

    const content = new TextEncoder().encode('test');
    await expect(
      encryptMessage('01HZXK5M8E3J6Q9P2RVTYWN4AB', content),
    ).rejects.toThrow('E2EE session not initialized');
  });
});

describe('space share content', () => {
  const dec = (b: Uint8Array) => parseMessageContent(b);

  it('carries entry references with fallback text for older clients', () => {
    const parsed = dec(
      buildSpaceShareContent([{ entryId: '01HSPACEENTRY', name: 'deck.pdf' }]),
    );
    expect(parsed.spaceRefs).toEqual([{ e: '01HSPACEENTRY', n: 'deck.pdf' }]);
    expect(parsed.textIsFallback).toBe(true);
    expect(parsed.text).toContain('deck.pdf');
  });

  it('keeps a typed caption as real text', () => {
    const parsed = dec(
      buildSpaceShareContent([{ entryId: 'e1', name: 'a' }], 'final version'),
    );
    expect(parsed.text).toBe('final version');
    expect(parsed.textIsFallback).toBe(false);
  });

  it('ignores malformed references and plain messages have none', () => {
    const raw = v1({ t: 'x', s: [{ e: 5 }, { e: '' }, null, 'e'] });
    expect(dec(raw).spaceRefs).toBeUndefined();
    expect(dec(buildMessageContent('hi')).spaceRefs).toBeUndefined();
  });

  it('carries references alongside text and attachments in one message', () => {
    const parsed = dec(
      buildMessageContent(
        'check it out',
        new Map([
          [
            'att1',
            {
              microThumb: new Uint8Array([1]),
              filename: 'shot.png',
              contentType: 'image/png',
            },
          ],
        ]),
        [{ entryId: 'e1', name: 'mockup.png' }],
      ),
    );
    expect(parsed.text).toBe('check it out');
    expect(parsed.textIsFallback).toBe(false);
    expect(parsed.spaceRefs).toEqual([{ e: 'e1', n: 'mockup.png' }]);
    expect(parsed.attachmentMeta?.get('att1')?.filename).toBe('shot.png');
  });

  it('rejects empty and oversized shares', () => {
    expect(() => buildSpaceShareContent([])).toThrow();
    expect(() =>
      buildSpaceShareContent(
        Array.from({ length: 11 }, (_, i) => ({ entryId: `e${i}`, name: 'n' })),
      ),
    ).toThrow();
  });
});

describe('parseMessageContent attachment names', () => {
  const RLO = String.fromCharCode(0x202e);
  function withName(fn: string) {
    const content = v1({ t: '', a: { 'att-1': { fn, ct: 'x' } } });
    return parseMessageContent(content).attachmentMeta?.get('att-1')?.filename;
  }

  it('strips an override that disguises the extension', () => {
    // Shows as "invoiceexe.pdf"; it is an .exe.
    expect(withName(`invoice${RLO}fdp.exe`)).toBe('invoicefdp.exe');
  });

  it('leaves ordinary names alone', () => {
    expect(withName('café 写真 🎉.png')).toBe('café 写真 🎉.png');
  });

  it('bounds the length', () => {
    expect(withName(`${'a'.repeat(1000)}.png`)?.length).toBe(255);
  });
});

describe('buildEditedContent', () => {
  const readJson = (bytes: Uint8Array) => {
    expect(bytes[0]).toBe(1);
    return JSON.parse(new TextDecoder().decode(bytes.subarray(1)));
  };
  const plain = (encryptedContent: Uint8Array) => ({
    encryptedContent,
    keyVersion: 0,
  });
  const edit = (content: Uint8Array, text: string) =>
    readJson(buildEditedContent(plain(content), text));

  it('replaces only the text, keeping fields this version does not know', () => {
    const json = {
      t: 'before',
      a: { 'att-1': { mt: 'AQID', fn: 'a.png', ct: 'image/png', alt: 'new' } },
      s: [{ e: 'e1', n: 'deck.pdf', rev: 4 }, { later: true }],
      poll: { q: 'lunch?' },
    };
    expect(edit(v1(json), 'after')).toEqual({ ...json, t: 'after' });
  });

  it('turns a caption typed on a bare Space share into real text', () => {
    const share = buildSpaceShareContent([{ entryId: 'e1', name: 'deck.pdf' }]);
    expect(edit(share, 'final cut')).toEqual({
      t: 'final cut',
      s: [{ e: 'e1', n: 'deck.pdf' }],
    });
  });

  it('puts the fallback line back when a Space share loses its caption', () => {
    const refs = [{ entryId: 'e1', name: 'deck.pdf' }];
    expect(
      buildEditedContent(plain(buildSpaceShareContent(refs, 'final cut')), ''),
    ).toEqual(buildSpaceShareContent(refs));
  });

  it('adds and clears the caption of an attachment', () => {
    const a = { 'att-1': { mt: '', fn: 'a.png', ct: 'image/png' } };
    expect(edit(v1({ t: '', a }), 'look')).toEqual({ t: 'look', a });
    expect(edit(v1({ t: 'look', a }), '')).toEqual({ t: '', a });
  });

  it('edits legacy raw text and empty content', () => {
    expect(edit(new TextEncoder().encode('\tlegacy'), 'new')).toEqual({
      t: 'new',
    });
    expect(edit(new Uint8Array(), 'new')).toEqual({ t: 'new' });
  });

  it('refuses a message that is still encrypted', () => {
    const stored = { encryptedContent: v1({ t: 'hi' }), keyVersion: 3 };
    expect(canEditContent(stored)).toBe(false);
    expect(() => buildEditedContent(stored, 'x')).toThrow('not decrypted');
  });

  it.each([
    ['broken JSON', Uint8Array.of(1, 0x7b)],
    ['JSON that is not an object', v1([1])],
    ['null', v1(null)],
    ['text that is not a string', v1({ t: { rich: true } })],
    ['a newer format byte', Uint8Array.of(2, 0x68, 0x69)],
    ['invalid UTF-8', Uint8Array.of(0x68, 0xff)],
  ])('refuses %s', (_name, content) => {
    expect(canEditContent(plain(content))).toBe(false);
    expect(() => buildEditedContent(plain(content), 'x')).toThrow(
      'cannot be edited',
    );
  });
});
