import { useEffect, useState } from 'react';
import {
  canExcludeOwnAudio,
  type UaPlatform,
} from '../utils/screenShareOwnAudio.ts';

interface UserAgentDataLike {
  platform?: string;
  getHighEntropyValues?: (
    hints: string[],
  ) => Promise<{ platform?: string; platformVersion?: string }>;
}

/** How this computer shares audio without Meza's own. */
export interface OwnAudioSupport {
  /** Whether Meza's own sound can be kept out of shared audio. */
  canExclude: boolean;
  /** Through the Linux desktop app's helper (utils/linuxShareAudio.ts). */
  linuxHelper: boolean;
  /** Linux Wayland, where the system picker says nothing of what it shared. */
  wayland: boolean;
}

const NONE: OwnAudioSupport = {
  canExclude: false,
  linuxHelper: false,
  wayland: false,
};

let cached: OwnAudioSupport | null = null;
let pending: Promise<OwnAudioSupport> | null = null;

async function readUaPlatform(): Promise<UaPlatform | null> {
  const uad = (navigator as Navigator & { userAgentData?: UserAgentDataLike })
    .userAgentData;
  if (!uad?.getHighEntropyValues) return null;
  const v = await uad.getHighEntropyValues(['platformVersion']);
  const platform = v.platform ?? uad.platform;
  if (!platform || v.platformVersion === undefined) return null;
  return { platform, platformVersion: v.platformVersion };
}

async function readSupport(): Promise<OwnAudioSupport> {
  // Linux desktop: Chromium can't, the app's PipeWire helper may.
  const linux = window.electronAPI?.screenShare?.linuxOwnAudio;
  if (linux) {
    const { available, wayland } = await linux.available();
    return { canExclude: available, linuxHelper: available, wayland };
  }
  return { ...NONE, canExclude: canExcludeOwnAudio(await readUaPlatform()) };
}

/**
 * Whether and how this computer can share system audio without Meza's own
 * sound (see screenShareOwnAudio.ts). Looked up once; never rejects, and
 * counts as "can't" when the browser can't say.
 */
export function loadOwnAudioSupport(): Promise<OwnAudioSupport> {
  if (cached) return Promise.resolve(cached);
  pending ??= readSupport()
    .catch(() => NONE)
    .then((result) => {
      cached = result;
      return result;
    });
  return pending;
}

/** loadOwnAudioSupport()'s canExclude. */
export function loadCanExcludeOwnAudio(): Promise<boolean> {
  return loadOwnAudioSupport().then((s) => s.canExclude);
}

/** React view of loadOwnAudioSupport(); null while it is looked up. */
export function useOwnAudioSupport(): OwnAudioSupport | null {
  const [value, setValue] = useState<OwnAudioSupport | null>(cached);
  useEffect(() => {
    if (value !== null) return;
    let live = true;
    void loadOwnAudioSupport().then((v) => {
      if (live) setValue(v);
    });
    return () => {
      live = false;
    };
  }, [value]);
  return value;
}

/** React view of loadCanExcludeOwnAudio(); null while it is looked up. */
export function useCanExcludeOwnAudio(): boolean | null {
  const support = useOwnAudioSupport();
  return support ? support.canExclude : null;
}
