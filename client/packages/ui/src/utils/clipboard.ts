/** What writing to the clipboard needs from the page; the real one by default. */
export interface ClipboardEnv {
  /** `navigator.clipboard`, absent outside a secure context (plain http). */
  clipboard?: { writeText(text: string): Promise<void> };
  /** Copies through a hidden textarea, the way before the Clipboard API. */
  execCopy?: (text: string) => boolean;
}

/**
 * Hidden textarea + execCommand('copy'). Works where the Clipboard API is
 * missing, as on a self-hosted server reached over plain http, or refuses,
 * as when the window lost focus to the menu that asked for the copy.
 */
function execCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  active?.focus?.({ preventScroll: true });
  return ok;
}

function pageEnv(): ClipboardEnv {
  return {
    clipboard:
      typeof navigator === 'undefined' ? undefined : navigator.clipboard,
    execCopy,
  };
}

/**
 * Puts `text` on the clipboard: the Clipboard API, else the old way.
 * Resolves whether it worked; never rejects.
 */
export async function copyText(
  text: string,
  env: ClipboardEnv = pageEnv(),
): Promise<boolean> {
  if (env.clipboard) {
    try {
      await env.clipboard.writeText(text);
      return true;
    } catch {
      // Refused (no focus, no permission): try the old way.
    }
  }
  return env.execCopy?.(text) ?? false;
}
