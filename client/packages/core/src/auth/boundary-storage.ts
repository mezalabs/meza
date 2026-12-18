import { isCapacitor, isElectron } from '../utils/platform.ts';
import { clearActiveDirectory } from './spoke-directory.ts';

// Only encrypted identity material is staged across a login intent. The wrapping
// key retains its existing sessionStorage (web) / localStorage (native) format.
export interface LoginMaterial {
  bundle: Uint8Array;
  wrapped: string;
  wrapping: string;
}
export const cryptoStores = [
  'key-bundle',
  'channel-keys',
  'cached-keys',
  'verification',
];
export function clearBoundaryStorage(
  tx: IDBTransaction,
  retainDirectory = false,
) {
  tx.objectStore('key-bundle').delete('current');
  for (const name of cryptoStores.slice(1)) tx.objectStore(name).clear();
  for (const key of [
    'meza-mk',
    'meza:emoji-cache',
    'meza:frequent-emojis',
    'meza:audio_settings',
    'meza:stream_settings',
    'meza:notification_settings',
    'meza:keybind_overrides',
    'meza:media_token',
    'meza:layout_preferences',
  ])
    localStorage.removeItem(key);
  if (!retainDirectory) clearActiveDirectory();
  if (isElectron() || isCapacitor()) localStorage.removeItem('meza-sk');
  else if (typeof sessionStorage !== 'undefined')
    sessionStorage.removeItem('meza-sk');
}
export function installMaterial(tx: IDBTransaction, material: LoginMaterial) {
  tx.objectStore('key-bundle').put({
    id: 'current',
    keyBundle: material.bundle,
  });
  installWrapping(material.wrapped, material.wrapping);
}
export function installWrapping(wrapped: string, wrapping: string) {
  localStorage.setItem('meza-mk', wrapped);
  (isElectron() || isCapacitor() ? localStorage : sessionStorage).setItem(
    'meza-sk',
    wrapping,
  );
}
