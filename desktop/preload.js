// What the app's own page may ask of the app around it: its version, and its
// updates (Settings shows them), a folder you pick, and whether its tab is on
// screen yet. Nothing else crosses: no Node, no files.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ytfeedApp', {
  /** { version, updates, previous }: `updates` is the updater's state, or null
   *  for a copy that doesn't update itself (one run from the repository);
   *  `previous` names the version goBack() returns to, or null. */
  info: () => ipcRenderer.invoke('app:info'),
  /** Look for a newer release now; resolves to the state it ends in. `anyway`
   *  takes the one you went back from too. */
  checkForUpdates: (anyway) => ipcRenderer.invoke('updates:check', anyway === true),
  /** Restart as the version before this one; rejects if it can't. */
  goBack: () => ipcRenderer.invoke('updates:go-back'),
  restartToUpdate: () => ipcRenderer.invoke('updates:restart'),
  openDownloadPage: () => ipcRenderer.invoke('updates:download-page'),
  /** The system's folder picker, for Local folders: the path, or null. */
  chooseFolder: () => ipcRenderer.invoke('folder:choose'),
  /** Resolves once this page's tab is on screen: at once, unless it was
   *  opened behind the one you're in (⌘-click), and then when you come to it. */
  whenShown: () => ipcRenderer.invoke('tab:when-shown'),
  /** Instant non-Spaces video fullscreen (macOS simple fullscreen). */
  setVideoFullscreen: (on) => ipcRenderer.invoke('video:fullscreen', !!on),
  onVideoFullscreenExit: (cb) => {
    const listener = () => cb()
    ipcRenderer.on('video:fullscreen-exit', listener)
    return () => ipcRenderer.removeListener('video:fullscreen-exit', listener)
  },
  /** The tab overview's own (/tab-overview); the app answers only that page.
   *  list() → { windows: [{ id, current, tabs: [{ id, title, path, icon,
   *  shot, active, audible, loaded }] }] }. */
  tabOverview: {
    list: () => ipcRenderer.invoke('overview:list'),
    select: (id) => ipcRenderer.invoke('overview:select', id),
    close: (id) => ipcRenderer.invoke('overview:close', id),
    hide: () => ipcRenderer.invoke('overview:hide'),
    open: (path, opts) => ipcRenderer.invoke('overview:open', path, opts),
    /** Before the tab now at `index` in window `windowId`, or a new window (null). */
    move: (id, windowId, index) => ipcRenderer.invoke('overview:move', id, windowId, index),
    onChange: (cb) => {
      const listener = () => cb()
      ipcRenderer.on('overview:changed', listener)
      return () => ipcRenderer.removeListener('overview:changed', listener)
    },
  },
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
// page only. Handled through main.js so every back trigger (mouse button,
// trackpad swipe, ⌘[, View → Back) shares the same fallback to the homepage.
for (const type of ['mousedown', 'mouseup']) {
  window.addEventListener(type, (e) => {
    if (e.button !== 3 && e.button !== 4) return
    e.preventDefault()
    if (type === 'mouseup') {
      ipcRenderer.send('nav:log', e.button === 3 ? 'mouse button back' : 'mouse button forward')
      ipcRenderer.send(e.button === 3 ? 'nav:back' : 'nav:forward')
    }
  }, true)
}

ipcRenderer.on('nav:home', (_e, { replace = true } = {}) => {
  const ev = new CustomEvent('ytfeed:go-home', { cancelable: true, detail: { replace } })
  window.dispatchEvent(ev)
  if (!ev.defaultPrevented && window.location.pathname !== '/') {
    if (replace) window.location.replace('/')
    else window.location.assign('/')
  }
})
