import { contextBridge, ipcRenderer } from 'electron';
import type { BoxView } from '../main/updateBox.js';

// The "updating" box's page (main/updateBox.ts). It draws what main sends and
// reports its buttons; it can do nothing else.

contextBridge.exposeInMainWorld('updateBox', {
  onState: (callback: (view: BoxView) => void) => {
    ipcRenderer.on('update-box:view', (_event, view: BoxView) =>
      callback(view),
    );
    // A view sent before the page loaded.
    ipcRenderer
      .invoke('update-box:view')
      .then(callback)
      .catch(() => {});
  },
  act: (action: string) => ipcRenderer.send('update-box:act', action),
});
