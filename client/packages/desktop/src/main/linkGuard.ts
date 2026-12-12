import { app, shell, type WebContents } from 'electron';
import { classifyLink, type LinkPolicy } from './linkPolicy.js';

function openExternally(url: string): void {
  // Pass the parsed, normalized form rather than the renderer's raw string.
  shell.openExternal(new URL(url).href).catch((err: unknown) => {
    console.warn('Failed to open link externally:', err);
  });
}

function guard(contents: WebContents, policy: LinkPolicy): void {
  // window.open and target=_blank: never create a window. Electron would
  // otherwise open a BrowserWindow, possibly with the app's preload.
  contents.setWindowOpenHandler(({ url }) => {
    const action = classifyLink(url, policy, 'new-window');
    if (action === 'external') openExternally(url);
    else if (action === 'download') contents.downloadURL(url);
    return { action: 'deny' };
  });

  // In-place navigation of the top frame (link without target, location.href,
  // a subframe navigating _top). Subframes navigating themselves are left
  // alone; they can't reach the preload bridge.
  const onNavigate = (event: Electron.Event, url: string) => {
    const action = classifyLink(url, policy, 'navigate');
    if (action === 'in-app') return;
    event.preventDefault();
    if (action === 'external') openExternally(url);
    else if (action === 'download') contents.downloadURL(url);
  };

  contents.on('will-navigate', (event) => onNavigate(event, event.url));

  // A same-origin page that redirects off-origin. Also fires for loadURL, so
  // a configured serverUrl must serve the app from its own origin.
  contents.on('will-redirect', (event) => {
    if (!event.isMainFrame) return;
    onNavigate(event, event.url);
  });

  // The app uses no <webview>; refuse any attempt to attach one.
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

/**
 * Applies the link policy to every webContents the app creates, now or later,
 * so a new window can't slip past it. Call before creating any window.
 */
export function installLinkGuard(policy: LinkPolicy): void {
  app.on('web-contents-created', (_event, contents) => guard(contents, policy));
}
