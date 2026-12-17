// What the app's own page may ask of the app around it: its version, and its
// updates (Settings shows them). Nothing else crosses: no Node, no files.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ytfeedApp', {
  /** { version, updates }: `updates` is the updater's state, or null for a
   *  copy that doesn't update itself (one run from the repository). */
  info: () => ipcRenderer.invoke('app:info'),
  /** Look for a newer release now; resolves to the state it ends in. */
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  restartToUpdate: () => ipcRenderer.invoke('updates:restart'),
  openDownloadPage: () => ipcRenderer.invoke('updates:download-page'),
  /** Calls back on every change of the updater's state; returns the unsubscribe. */
  onUpdateState: (cb) => {
    const listener = (_e, state) => cb(state)
    ipcRenderer.on('updates:state', listener)
    return () => ipcRenderer.removeListener('updates:state', listener)
  },
})
