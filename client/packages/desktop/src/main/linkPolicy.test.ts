import { describe, expect, it } from 'vitest';
import { classifyLink, createLinkPolicy, originOf } from './linkPolicy.js';

const prod = createLinkPolicy({
  appUrls: ['meza://app/index.html'],
  mediaUrls: ['https://api.meza.chat', 'meza://app/index.html'],
});

const dev = createLinkPolicy({
  appUrls: ['http://localhost:11710'],
  mediaUrls: ['https://api.meza.chat', 'http://localhost:11710'],
});

const custom = createLinkPolicy({
  appUrls: ['https://chat.example.org/'],
  mediaUrls: ['https://chat.example.org/', 'https://chat.example.org/'],
});

describe('originOf', () => {
  it('handles custom schemes, which URL.origin reports as "null"', () => {
    expect(new URL('meza://app/x').origin).toBe('null');
    expect(originOf('meza://app/index.html')).toBe('meza://app');
    expect(originOf('MEZA://APP/x')).toBe('meza://app');
  });

  it('keeps non-default ports and drops default ones', () => {
    expect(originOf('http://localhost:4080/a')).toBe('http://localhost:4080');
    expect(originOf('https://chat.example.org:443/')).toBe(
      'https://chat.example.org',
    );
  });

  it('returns null for hostless or malformed URLs', () => {
    expect(originOf('mailto:a@b.c')).toBeNull();
    expect(originOf('javascript:alert(1)')).toBeNull();
    expect(originOf('not a url')).toBeNull();
  });
});

describe('createLinkPolicy', () => {
  it('normalizes, dedupes and drops unparsable or empty entries', () => {
    expect(
      createLinkPolicy({
        appUrls: ['https://A.example/x', 'https://a.example/', '', undefined],
        mediaUrls: ['::nope::'],
      }),
    ).toEqual({ appOrigins: ['https://a.example'], mediaOrigins: [] });
  });
});

describe('classifyLink', () => {
  describe('web and mail links leave for the system handler', () => {
    it.each([
      'https://example.com/page',
      'http://example.com/',
      'mailto:someone@example.com',
      'mailto:someone@example.com?subject=hi',
      'https://www.youtube.com/watch?v=x',
    ])('%s', (url) => {
      for (const ctx of ['new-window', 'navigate'] as const) {
        expect(classifyLink(url, prod, ctx)).toBe('external');
      }
    });
  });

  describe('everything else is denied', () => {
    it.each([
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      'file:///etc/passwd',
      'file://server/share/x.exe',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.com/uuid',
      'smb://evil.com/share',
      'ms-msdt:/id PCWDiagnostic',
      'vscode://file/x',
      'tel:+15550100',
      'about:blank',
      'chrome://settings',
      '//evil.com/path',
      '/relative/path',
      '',
      'not a url',
      'https://',
    ])('%s', (url) => {
      for (const ctx of ['new-window', 'navigate'] as const) {
        expect(classifyLink(url, prod, ctx)).toBe('deny');
      }
    });
  });

  describe('app origins', () => {
    it('navigates in place within meza://app', () => {
      expect(classifyLink('meza://app/index.html', prod, 'navigate')).toBe(
        'in-app',
      );
      expect(classifyLink('meza://app/channels/1', prod, 'navigate')).toBe(
        'in-app',
      );
      expect(classifyLink('MEZA://App/x', prod, 'navigate')).toBe('in-app');
    });

    it('never opens a new window on meza://app, nor hands it to the OS', () => {
      expect(classifyLink('meza://app/index.html', prod, 'new-window')).toBe(
        'deny',
      );
    });

    it('denies other meza:// hosts (deep links are not pages)', () => {
      expect(classifyLink('meza://channel/123', prod, 'navigate')).toBe('deny');
      expect(classifyLink('meza://evil/x', prod, 'new-window')).toBe('deny');
    });

    it('navigates in place on the dev server, and opens new windows in the browser', () => {
      expect(classifyLink('http://localhost:11710/x', dev, 'navigate')).toBe(
        'in-app',
      );
      expect(classifyLink('http://localhost:11710/x', dev, 'new-window')).toBe(
        'external',
      );
    });

    it('treats other ports and schemes on the dev host as external', () => {
      expect(classifyLink('http://localhost:4080/', dev, 'navigate')).toBe(
        'external',
      );
      expect(classifyLink('https://localhost:11710/', dev, 'navigate')).toBe(
        'external',
      );
    });

    it('navigates in place on a configured serverUrl origin', () => {
      expect(
        classifyLink('https://chat.example.org/login', custom, 'navigate'),
      ).toBe('in-app');
      expect(
        classifyLink('HTTPS://CHAT.EXAMPLE.ORG:443/x', custom, 'navigate'),
      ).toBe('in-app');
      expect(classifyLink('http://chat.example.org/', custom, 'navigate')).toBe(
        'external',
      );
      expect(
        classifyLink('https://evil.chat.example.org/', custom, 'navigate'),
      ).toBe('external');
      expect(
        classifyLink('https://chat.example.org.evil.com/', custom, 'navigate'),
      ).toBe('external');
    });

    it('is not fooled by userinfo', () => {
      const appLike = createLinkPolicy({
        appUrls: ['https://app.meza.chat'],
        mediaUrls: ['https://api.meza.chat'],
      });
      expect(
        classifyLink('https://app.meza.chat@evil.com/', appLike, 'navigate'),
      ).toBe('external');
      expect(
        classifyLink('https://app.meza.chat:pw@evil.com/', appLike, 'navigate'),
      ).toBe('external');
      expect(
        classifyLink(
          'https://api.meza.chat@evil.com/media/x',
          appLike,
          'new-window',
        ),
      ).toBe('external');
    });
  });

  describe('media attachments download in the app', () => {
    it('downloads /media/ URLs from the API server', () => {
      const url = 'https://api.meza.chat/media/01ABC?token=secret';
      expect(classifyLink(url, prod, 'new-window')).toBe('download');
      expect(classifyLink(url, prod, 'navigate')).toBe('download');
    });

    it('downloads /media/ URLs from the dev server origin', () => {
      expect(
        classifyLink('http://localhost:11710/media/01ABC', dev, 'new-window'),
      ).toBe('download');
    });

    it('does not download other paths or hosts', () => {
      expect(
        classifyLink('https://api.meza.chat/other', prod, 'new-window'),
      ).toBe('external');
      expect(
        classifyLink('https://evil.com/media/01ABC', prod, 'new-window'),
      ).toBe('external');
      expect(
        classifyLink('http://api.meza.chat/media/01ABC', prod, 'new-window'),
      ).toBe('external');
    });
  });
});
