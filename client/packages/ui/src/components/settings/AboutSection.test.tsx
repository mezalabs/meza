import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateLine } from './AboutSection.tsx';
import type { UpdateView } from './about.ts';
import { SettingsView } from './SettingsView.tsx';

beforeEach(() => {
  vi.stubGlobal('__APP_VERSION__', 'a329cde6');
  vi.stubGlobal('__APP_BUILD_DATE__', '2026-12-19');
});
afterEach(() => vi.unstubAllGlobals());

const text = (html: string) => html.replace(/<[^>]+>/g, '');

describe('the About page in Settings', () => {
  it('opens without being listed or highlighted in the sidebar', () => {
    const html = renderToStaticMarkup(<SettingsView section="about" />);
    const [nav = '', page = ''] = html.split('</nav>');
    expect(page).toContain('Meza is end-to-end encrypted, real-time chat.');
    expect(nav).not.toContain('>About<');
    expect(nav).not.toContain('aria-current');
    expect(nav).toContain('title="About Meza"');
  });

  it('has the links and no update link on the web', () => {
    const html = renderToStaticMarkup(<SettingsView section="about" />);
    expect(html).toContain('a329cde6 (2026-12-19)');
    expect(html).toContain('href="https://github.com/mezalabs/meza/releases"');
    expect(html).toContain('href="mailto:security@meza.chat"');
    expect(html).not.toContain('Check for updates');
  });
});

describe('UpdateLine', () => {
  const render = (view: UpdateView) =>
    renderToStaticMarkup(
      <UpdateLine view={view} onCheck={() => {}} onInstall={() => {}} />,
    );
  const version = '0.4.18';

  it.each<[UpdateView, string, string | null]>([
    [{ kind: 'idle' }, '', 'Check for updates'],
    [{ kind: 'checking' }, 'Checking…', null],
    [{ kind: 'current' }, 'Up to date', null],
    [{ kind: 'none-found' }, 'No update found', null],
    [{ kind: 'ready', version }, '0.4.18 is ready.', 'Restart to update'],
    [
      { kind: 'failed', during: 'check', manual: false },
      'Couldn’t check for updates.',
      'Try again',
    ],
    [
      { kind: 'failed', during: 'update', manual: true },
      'Update failed.',
      'Try again',
    ],
  ])('%o', (view, status, action) => {
    const html = render(view);
    expect(text(html.match(/<output.*<\/output>/)?.[0] ?? 'missing')).toBe(
      status,
    );
    expect(html.match(/<button[^>]*>([^<]*)/)?.[1] ?? null).toBe(action);
  });

  it('keeps the percentage out of what screen readers announce', () => {
    const html = render({ kind: 'downloading', version, percent: 42 });
    expect(text(html)).toBe('·Downloading 0.4.18…42%');
    expect(text(html.match(/<output.*<\/output>/)?.[0] ?? '')).toBe(
      'Downloading 0.4.18…',
    );
  });

  it('offers a manual download unless only the network failed', () => {
    const check = (manual: boolean) =>
      render({ kind: 'failed', during: 'check', manual });
    expect(check(false)).not.toContain('Download manually');
    expect(check(true)).toContain('Download manually');
    expect(
      render({ kind: 'failed', during: 'update', manual: true }),
    ).toContain('Download manually');
  });

  it('links to the release where the app can’t install it', () => {
    const releaseUrl = 'https://example.test/release';
    const html = render({ kind: 'available', version, releaseUrl });
    expect(html).toContain(`href="${releaseUrl}"`);
    expect(html).not.toContain('<button');
  });
});
