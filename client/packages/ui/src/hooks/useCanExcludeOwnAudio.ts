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

let cached: boolean | null = null;
let pending: Promise<boolean> | null = null;

async function readUaPlatform(): Promise<UaPlatform | null> {
  const uad = (navigator as Navigator & { userAgentData?: UserAgentDataLike })
    .userAgentData;
  if (!uad?.getHighEntropyValues) return null;
  const v = await uad.getHighEntropyValues(['platformVersion']);
  const platform = v.platform ?? uad.platform;
  if (!platform || v.platformVersion === undefined) return null;
  return { platform, platformVersion: v.platformVersion };
}

/**
 * Whether this computer can share system audio without Meza's own sound
 * (see screenShareOwnAudio.ts). Looked up once; false until known or when
 * the browser can't say.
 */
export function loadCanExcludeOwnAudio(): Promise<boolean> {
  if (cached !== null) return Promise.resolve(cached);
  pending ??= readUaPlatform()
    .then(canExcludeOwnAudio)
    .catch(() => false)
    .then((result) => {
      cached = result;
      return result;
    });
  return pending;
}

/** React view of loadCanExcludeOwnAudio(); null while it is looked up. */
export function useCanExcludeOwnAudio(): boolean | null {
  const [value, setValue] = useState<boolean | null>(cached);
  useEffect(() => {
    if (value !== null) return;
    let live = true;
    void loadCanExcludeOwnAudio().then((v) => {
      if (live) setValue(v);
    });
    return () => {
      live = false;
    };
  }, [value]);
  return value;
}
