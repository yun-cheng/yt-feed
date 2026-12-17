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

// A mouse's back and forward buttons. Chrome makes them Back and Forward
// itself; Electron leaves that to the app, and on a Mac it doesn't even send
// the app-command it sends elsewhere. The page sees them as buttons 3 and 4.
// Not in YouTube's player, which is a frame of its own: this runs in the app's
// page only.
for (const type of ['mousedown', 'mouseup']) {
  window.addEventListener(type, (e) => {
    if (e.button !== 3 && e.button !== 4) return
    e.preventDefault()
    if (type === 'mouseup') e.button === 3 ? history.back() : history.forward()
  }, true)
}
