// What the tab strip (tabstrip.html) may ask of the app: the tabs to draw, and
// the few things a strip does to them. Nothing else crosses.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('tabStrip', {
  /** Calls back with { tabs: [{ id, title, loading, audible, muted }], active,
   *  fullscreen } whenever any of it changes, and once at the start. */
  onState: (cb) => {
    ipcRenderer.on('strip:state', (_e, state) => cb(state))
    ipcRenderer.send('strip:ready')
  },
  select: (id) => ipcRenderer.send('strip:select', id),
  close: (id) => ipcRenderer.send('strip:close', id),
  newTab: () => ipcRenderer.send('strip:new'),
  /** Show or hide every tab at a glance. */
  overview: () => ipcRenderer.send('strip:overview'),
  back: () => ipcRenderer.send('strip:back'),
  forward: () => ipcRenderer.send('strip:forward'),
  reload: () => ipcRenderer.send('strip:reload'),
  home: () => ipcRenderer.send('strip:home'),
  /** Dropped on its own strip, before the tab now at `index`. */
  move: (id, index) => ipcRenderer.send('strip:move', id, index),
  /** Dropped away from its strip, at this point on the screen: onto another
   *  window's strip, or off into a window of its own. `grab` is where on the
   *  tab it was held, so a new window lands under the pointer. */
  drop: (id, screenX, screenY, grab) => ipcRenderer.send('strip:drop', id, screenX, screenY, grab),
  /** Live pointer updates while a tab is dragged off its own strip, so main.js
   *  can show the floating ghost and slide another window's tabs apart. */
  dragMove: (id, screenX, screenY, grab, out, width) =>
    ipcRenderer.send('strip:drag-move', id, screenX, screenY, grab, out, width),
  dragEnd: () => ipcRenderer.send('strip:drag-end'),
  /** Called on a target window while another window's tab hovers its strip. */
  onIncoming: (cb) => { ipcRenderer.on('strip:incoming', (_e, info) => cb(info)) },
  menu: (id) => ipcRenderer.send('strip:menu', id),
  mute: (id) => ipcRenderer.send('strip:mute', id),
})
