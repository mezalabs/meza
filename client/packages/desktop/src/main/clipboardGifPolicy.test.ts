import { describe, expect, it } from 'vitest';
import {
  gifUrlFromClipboardHtml,
  isFetchableUrl,
  isGifBytes,
  isPublicAddress,
} from './clipboardGifPolicy.js';

describe('gifUrlFromClipboardHtml', () => {
  it('reads the one <img> Chromium puts beside a copied image', () => {
    expect(
      gifUrlFromClipboardHtml(
        `<meta charset='utf-8'><img src="https://media.example.com/a/cat.gif" alt="cat"/>`,
      )?.href,
    ).toBe('https://media.example.com/a/cat.gif');
  });

  it('takes Windows clipboard fragments, single quotes and entities', () => {
    expect(
      gifUrlFromClipboardHtml(
        "<html><body><!--StartFragment--><img alt='x' src='https://cdn.example.com/x.GIF?w=1&amp;h=2'><!--EndFragment--></body></html>",
      )?.href,
    ).toBe('https://cdn.example.com/x.GIF?w=1&h=2');
  });

  it('refuses anything but one https .gif', () => {
    for (const html of [
      '<img src="http://example.com/cat.gif">',
      '<img src="https://example.com/cat.png">',
      '<img src="https://example.com/cat.gif.png">',
      '<img src="data:image/gif;base64,R0lGOD">',
      '<img src="/relative.gif">',
      '<img alt="no src">',
      '<img src="https://a.example.com/1.gif"><img src="https://a.example.com/2.gif">',
      '',
    ])
      expect(gifUrlFromClipboardHtml(html), html).toBeNull();
  });
});

describe('isFetchableUrl', () => {
  it('allows public https hosts', () => {
    expect(isFetchableUrl(new URL('https://media.tenor.com/x/y.gif'))).toBe(
      true,
    );
  });

  it('keeps off the local network and plain http', () => {
    for (const url of [
      'http://example.com/a.gif',
      'https://localhost/a.gif',
      'https://router/a.gif',
      'https://192.168.1.1/a.gif',
      'https://10.0.0.1/a.gif',
      'https://[::1]/a.gif',
      'https://printer.local/a.gif',
      'https://nas.home.arpa/a.gif',
      'https://user:pw@example.com/a.gif',
      'https://localhost./a.gif',
      'https://printer.local./a.gif',
    ])
      expect(isFetchableUrl(new URL(url)), url).toBe(false);
  });
});

describe('isGifBytes', () => {
  it('checks the signature, not what the server said', () => {
    expect(isGifBytes(new TextEncoder().encode('GIF89a....'))).toBe(true);
    expect(isGifBytes(new TextEncoder().encode('GIF87a'))).toBe(true);
    expect(isGifBytes(new TextEncoder().encode('<html>'))).toBe(false);
    expect(isGifBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
  });
});

describe('isPublicAddress', () => {
  it('allows public addresses', () => {
    for (const ip of [
      '93.184.216.34',
      '1.1.1.1',
      '2606:4700::1111',
      '::ffff:93.184.216.34',
      '64:ff9b::93.184.216.34',
      '2002:5db8:d822::1',
    ])
      expect(isPublicAddress(ip), ip).toBe(true);
  });

  it('refuses loopback, private, link-local and the like', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:192.168.1.1',
      '::ffff:7f00:1',
      'fe80::1%lo0',
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
  });

  it('refuses private addresses inside IPv6 transition addresses', () => {
    for (const ip of [
      '::127.0.0.1', // IPv4-compatible
      '::a00:1',
      '64:ff9b::10.0.0.1', // NAT64
      '64:ff9b::7f00:1',
      '64:ff9b:1::5db8:d822', // local-use NAT64
      '2002:7f00:1::', // 6to4
      '2002:c0a8:101::1',
      '2002:a9fe:a9fe::',
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
  });
});
