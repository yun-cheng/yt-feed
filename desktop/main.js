// YT Feed as a Mac app: windows and tabs over the app's own backend, run on
// this Mac.
//
// Each window is a browser pointed at http://localhost:<port>, served by the
// backend this process starts (services.js). Not a file:// page: YouTube's
// player refuses to load in a page without a real web origin, and the backend
// already serves the built frontend for the Docker image.
//
// Tabs are the app's own, in the title bar as in Safari and Chrome: each
// window is a tab strip (tabstrip.html) over one page per tab, and a tab can
// be dragged to another window or off into one of its own.
//
// Closing the last window keeps the app running in the menu bar, so the scans
// carry on and the window comes back instantly; Quit stops everything.

const { app, BaseWindow, Menu, Notification, Tray, WebContentsView, clipboard, dialog, ipcMain, nativeImage, nativeTheme, screen, shell, session } = require('electron')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const services = require('./services')
const player = require('./player')
const links = require('./links')
const updates = require('./updates')
const menus = require('./menus')
const tabsLib = require('./tabs')

// Everything this app keeps, in one folder: ~/Library/Application Support/YT
// Feed, or another when asked (a test run, a second profile). Inside it, data/
// is the backend's (the database, downloads, keys), logs/ and run/ are the
// services', and browser/ is the window's own cookies and caches, set before
// anything reads it so they move with the rest.
const HOME = process.env.YTFEED_HOME
  ? path.resolve(process.env.YTFEED_HOME)
  : path.join(app.getPath('appData'), 'YT Feed')
app.setPath('userData', path.join(HOME, 'browser'))

let tray = null
let running = null       // what services.startAll returned
let startupAbort = null  // AbortController for canceling startup on early quit
let openServer = null    // loopback listener for POST /api/desktop/open
let ready = false        // the app's first page is up
let pendingPath = null   // a ytfeed:// link that came before that
let quitting = false
let stopped = false
let updater = null       // updates.createUpdater, in the packaged app
let relaunchAfterQuit = false

function appOrigin() {
  return running ? running.url : `http://localhost:${services.ports().app}`
}

function isAppUrl(url) {
  try { return new URL(url).origin === new URL(appOrigin()).origin } catch { return false }
}

/** Open a link in the user's browser, tagging YouTube links with #ytfeed-web
 *  so the Chrome extension leaves them there instead of bouncing them back. */
function openInBrowser(raw) {
  if (!links.isSafeExternalUrl(raw)) return
  void shell.openExternal(links.markBrowserUrl(raw))
}

// ── Windows and tabs ────────────────────────────────────────────────────────
//
// A window ("frame") is a BaseWindow with no title bar of its own: across its
// top, the tab strip (tabstrip.html, in a view of its own, with the traffic
// lights at its left), and below it the pages, one view per tab, only the one
// shown visible. A tab can move to another window: its view moves with it,
// page and all.

const STRIP_HEIGHT = 38
const frames = new Set()
let firstFrame = null    // the window the app starts in: the starting screen, the claim, the first page
let lastFocused = null   // the window to bring back, or to open a tab in
let nextTabId = 1
// Closed, newest last, for File → Reopen Closed Tab: a tab, or a whole window.
const closed = []
const MAX_CLOSED = 25
// The window put away when the last one was closed: the app is in the menu bar
// only, and that window is the one that comes back, as it was.
const parked = new Set()

function frameList() {
  return [...frames].filter((f) => !f.win.isDestroyed())
}

/** The window you're in, or were in last. */
function currentFrame() {
  const focused = BaseWindow.getFocusedWindow()
  const f = focused && frameList().find((x) => x.win === focused)
  if (f) return f
  if (lastFocused && frames.has(lastFocused) && !lastFocused.win.isDestroyed()) return lastFocused
  return frameList().find((x) => !parked.has(x)) || frameList()[0] || null
}

function anyOpen() {
  return frameList().some((f) => !parked.has(f))
}

function findTab(id) {
  for (const frame of frames) {
    const index = frame.tabs.findIndex((t) => t.id === id)
    if (index >= 0) return { frame, tab: frame.tabs[index], index }
  }
  return null
}

function tabOfContents(wc) {
  for (const frame of frames) {
    const tab = frame.tabs.find((t) => t.view.webContents === wc)
    if (tab) return { frame, tab }
  }
  return null
}

function frameOfStrip(wc) {
  return frameList().find((f) => f.strip && f.strip.webContents === wc) || null
}

/** Where a new window goes: down and right of `from`, as macOS cascades them. */
function stepFrom(from) {
  const b = from.win.getBounds()
  return { x: b.x + 24, y: b.y + 24, width: b.width, height: b.height }
}

/** A new, empty window. Tabs come with addTab; it shows with its first. */
function createFrame({ bounds = null } = {}) {
  const near = currentFrame()
  const win = new BaseWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    ...(bounds || (near && !parked.has(near) ? stepFrom(near) : {})),
    title: 'YT Feed',
    show: false,
    // The tab strip is the title bar: the traffic lights sit at its left,
    // centred in its height.
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 13 },
    enableLargerThanScreen: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#ffffff',
  })
  const frame = { win, strip: null, tabs: [], active: null, fullscreen: false, videoFull: null, enteredForVideo: false, enteredSimpleForVideo: false, preSimpleBounds: null, overview: null, overviewShown: false }
  frames.add(frame)
  if (!firstFrame) firstFrame = frame

  win.on('focus', () => {
    lastFocused = frame
    if (frame.enteredSimpleForVideo && !win.isFullScreen()) {
      win.setAlwaysOnTop(true, 'screen-saver')
    }
    if (frame.active) {
      markSeen(frame.active)
      frame.active.view.webContents.focus()
    }
  })
  win.on('resize', () => layout(frame))
  win.on('blur', () => {
    cancelCmdHold()
    if (frame.enteredSimpleForVideo) win.setAlwaysOnTop(false)
  })
  win.on('enter-full-screen', () => {
    if (frame.enteredSimpleForVideo) {
      frame.enteredSimpleForVideo = false
      frame.preSimpleBounds = null
      win.setAlwaysOnTop(false)
    }
    frame.fullscreen = true
    sendState(frame)
    layout(frame)
  })
  win.on('leave-full-screen', () => {
    frame.fullscreen = false
    frame.enteredForVideo = false
    const vt = frame.videoFull
    frame.videoFull = null
    win.setWindowButtonVisibility?.(true)
    sendState(frame)
    layout(frame)
    // If macOS left fullscreen directly (green traffic light, ⌃⌘F, View menu),
    // also release Chromium's HTML fullscreen element so the player doesn't
    // stay stuck at `:fullscreen` covering the whole window.
    if (vt && !vt.view.webContents.isDestroyed()) {
      vt.view.webContents.send('video:fullscreen-exit')
      vt.view.webContents.executeJavaScript('if (document.fullscreenElement) document.exitFullscreen().catch(() => {})').catch(() => {})
    }
  })
  // Back and forward as a Mac sends them: a swipe, from a trackpad set to
  // three-finger swipes, or from a mouse whose own software (Logi Options)
  // turns its back and forward buttons into one. Buttons that reach the page
  // as buttons are preload.js's.
  win.on('swipe', (_e, direction) => {
    navLog('swipe', direction)
    if (direction === 'left') goBack(frame)
    else if (direction === 'right') goForward(frame)
  })
  win.on('moved', saveSoon)
  win.on('resized', saveSoon)
  // Closing the last window puts it away: the app stays in the menu bar, and
  // the window comes back as it was. Any other closes, and can be reopened.
  win.on('close', (e) => {
    if (quitting) return
    if (!frameList().some((o) => o !== frame && !parked.has(o))) {
      e.preventDefault()
      park(frame)
      return
    }
    if (frame.tabs.length) {
      remember(frame.tabs.length === 1
        ? { kind: 'tab', url: tabUrl(frame.tabs[0]) }
        : { kind: 'window', bounds: win.getBounds(), tabs: frame.tabs.map((t) => ({ url: tabUrl(t), title: t.title, icon: t.icon })) })
    }
  })
  win.on('closed', () => {
    for (const t of frame.tabs) closeContents(t)
    frame.tabs = []
    if (frame.strip && !frame.strip.webContents.isDestroyed()) frame.strip.webContents.close()
    if (frame.overview && !frame.overview.webContents.isDestroyed()) frame.overview.webContents.close()
    frames.delete(frame)
    overviewsChanged()
    parked.delete(frame)
    if (lastFocused === frame) lastFocused = null
    if (firstFrame === frame) firstFrame = frameList()[0] || null
    saveSoon()
  })
  return frame
}

function ensureStrip(frame) {
  if (frame.strip) return
  const strip = new WebContentsView({
    webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      preload: path.join(__dirname, 'strip-preload.js'),
    },
  })
  strip.setBackgroundColor('#00000000')
  frame.strip = strip
  frame.win.contentView.addChildView(strip)
  watchCmdHold(strip.webContents, () => frameOfStrip(strip.webContents))
  strip.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const keepStrip = (e, to) => {
    if (!links.isBundledDesktopFile(to, __dirname, ['tabstrip.html'])) e.preventDefault()
  }
  strip.webContents.on('will-navigate', keepStrip)
  strip.webContents.on('will-redirect', keepStrip)
  // The strip never keeps the keyboard: a click on it hands it back to the page.
  strip.webContents.on('focus', () => { if (frame.active) frame.active.view.webContents.focus() })
  void strip.webContents.loadFile(path.join(__dirname, 'tabstrip.html'))
  layout(frame)
}

/** Exit instant borderless video fullscreen and restore window bounds & chrome. */
function exitVideoSimpleFullScreen(frame) {
  if (frame.win.isDestroyed()) return
  frame.win.setAlwaysOnTop(false)
  if (frame.preSimpleBounds) {
    frame.win.setBounds(frame.preSimpleBounds, false)
  }
  frame.win.setWindowButtonVisibility?.(true)
  frame.preSimpleBounds = null
  layout(frame)
}

/** Lay the strip and the page shown over the window. A video full screen
 *  takes it all. */
function layout(frame) {
  if (frame.win.isDestroyed()) return
  const [width, height] = frame.win.getContentSize()
  const full = !!frame.videoFull
  const top = full ? 0 : STRIP_HEIGHT
  if (frame.strip) {
    frame.strip.setVisible(!full)
    frame.strip.setBounds({ x: 0, y: 0, width, height: STRIP_HEIGHT })
  }
  const page = { x: 0, y: top, width, height: Math.max(0, height - top) }
  if (frame.active) frame.active.view.setBounds(page)
  if (frame.overview) {
    frame.overview.setVisible(frame.overviewShown && !full)
    frame.overview.setBounds(page)
  }
}

function tabUrl(tab) {
  const wc = tab.view.webContents
  const at = wc.isDestroyed() ? '' : wc.getURL()
  return at && at !== 'about:blank' ? at : tab.url
}

function navState(frame) {
  const wc = frame && frame.active ? frame.active.view.webContents : null
  if (!wc || wc.isDestroyed()) return { canBack: false, canForward: false, isHome: true }
  const current = wc.getURL()
  const onApp = isAppUrl(current)
  let isHome = true
  if (onApp) {
    try { isHome = new URL(current).pathname === '/' } catch { isHome = true }
  }
  return {
    canBack: historyTarget(wc, -1) >= 0 || (onApp && !isHome),
    canForward: historyTarget(wc, 1) >= 0,
    isHome,
  }
}

function stateOf(frame) {
  return {
    tabs: frame.tabs.map((t) => ({
      id: t.id, title: t.title, icon: t.icon || '', loading: t.loading, audible: t.audible,
      muted: !t.view.webContents.isDestroyed() && t.view.webContents.isAudioMuted() && !process.env.YTFEED_SILENT,
      unseen: t.unseen,
    })),
    active: frame.active ? frame.active.id : null,
    fullscreen: frame.fullscreen,
    nav: navState(frame),
  }
}

function sendState(frame) {
  if (frame.strip && !frame.strip.webContents.isDestroyed()) frame.strip.webContents.send('strip:state', { ...stateOf(frame), overview: frame.overviewShown })
  overviewsChanged()
  if (frame.active && !frame.win.isDestroyed()) frame.win.setTitle(frame.active.title || 'YT Feed')
}

/**
 * A new tab in `frame`.
 *   url         what it opens (null: nothing yet, as the first tab at launch)
 *   index       where in the strip (default: after the one shown)
 *   activate    show it (otherwise it opens behind, and its video waits)
 *   lazy        don't load it until it's shown (tabs brought back at launch)
 */
function addTab(frame, { url = null, index = null, activate = true, lazy = false, title = '', icon = '', opener = null } = {}) {
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      // The version, updates, and whether this tab has been seen (preload.js;
      // answered by appBridge).
      preload: path.join(__dirname, 'preload.js'),
      // A video starts with sound, whether you clicked your way to it or
      // opened it from YouTube: in a browser, the latter starts muted.
      // Electron's default today, spelled out so a change of default can't
      // quietly bring the muted starts back (the smoke run would catch it).
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#ffffff')
  const tab = {
    id: nextTabId++, view, url, title: title || 'YT Feed', icon, loading: false, audible: false,
    lazy: lazy && !!url, unseen: !activate && !lazy, waiting: [],
    // The tab it was opened from, while that's remembered (tabs.js, openers).
    opener: null,
  }
  tab.opener = opener
  wireTab(frame, tab)
  const at = index ?? tabsLib.insertIndex(frame.tabs.length, frame.tabs.indexOf(frame.active))
  frame.tabs.splice(Math.max(0, Math.min(at, frame.tabs.length)), 0, tab)
  view.setVisible(false)
  frame.win.contentView.addChildView(view)
  keepOverviewOnTop(frame)
  // The page first, then the strip: the first page made is the window's
  // first page (Playwright's firstWindow in the smoke run).
  if (url && !tab.lazy) void view.webContents.loadURL(url)
  ensureStrip(frame)
  if (activate || !frame.active) selectTab(frame, tab)
  else sendState(frame)
  if (!frame.win.isVisible() && !parked.has(frame) && !process.env.YTFEED_HIDDEN) frame.win.show()
  saveSoon()
  return tab
}

function wireTab(frame, tab) {
  const wc = tab.view.webContents
  watchCmdHold(wc, () => tabOfContents(wc)?.frame || null)
  // For test runs: everything plays as usual, and none of it is heard.
  if (process.env.YTFEED_SILENT) wc.setAudioMuted(true)
  const owner = () => tabOfContents(wc)?.frame || frame
  wc.on('page-title-updated', (_e, title) => { tab.title = title; sendState(owner()); saveSoon() })
  wc.on('did-start-loading', () => { tab.loading = true; sendState(owner()) })
  wc.on('did-stop-loading', () => { tab.loading = false; sendState(owner()) })
  wc.on('did-navigate', () => { tab.url = wc.getURL(); tab.failedUrl = null; sendState(owner()); saveSoon() })
  wc.on('did-fail-load', (_e, code, _what, url, isMain) => {
    if (isMain && code !== -3 && isAppUrl(url)) tab.failedUrl = url // -3: another page was asked for instead
  })
  wc.on('render-process-gone', (_e, { reason }) => pageGone(wc, tab, reason))
  wc.on('did-navigate-in-page', () => { tab.url = wc.getURL(); navLog('page now', tab.url); sendState(owner()); saveSoon() })
  wc.on('audio-state-changed', (e) => { tab.audible = !!e.audible; sendState(owner()) })
  // The page's icon: the channel's avatar on a video or channel page, the
  // app's own elsewhere (the frontend's title.ts). Only an image address.
  wc.on('page-favicon-updated', (_e, icons) => {
    const icon = (icons || []).find((u) => /^(https?:|data:image\/)/.test(u)) || ''
    if (icon === tab.icon) return
    tab.icon = icon
    sendState(owner())
  })
  // Off the app's pages (the starting screen), no icon of theirs stays. A
  // page back from the cache keeps its own without telling again.
  wc.on('did-navigate', (_e, to) => { if (!isAppUrl(to) && tab.icon) { tab.icon = ''; sendState(owner()) } })
  // A video's HTML5 full screen (fallback when a page uses requestFullscreen):
  // the window goes full screen if it wasn't, and the page takes all of it,
  // strip and all. Deferring `setFullScreen` out of the HTML fullscreen
  // callbacks keeps Blink's `document.fullscreenElement` consistent.
  wc.on('enter-html-full-screen', () => {
    const f = owner()
    f.videoFull = tab
    if (!f.win.isFullScreen()) {
      f.enteredForVideo = true
      setTimeout(() => {
        if (!f.win.isDestroyed() && f.videoFull === tab && !f.win.isFullScreen()) f.win.setFullScreen(true)
      }, 50)
    }
    layout(f)
  })
  wc.on('leave-html-full-screen', () => {
    const f = owner()
    const shouldLeaveWin = f.enteredForVideo
    f.videoFull = null
    f.enteredForVideo = false
    layout(f)
    if (shouldLeaveWin && f.win.isFullScreen()) {
      setTimeout(() => {
        if (!f.win.isDestroyed() && !f.videoFull && f.win.isFullScreen()) f.win.setFullScreen(false)
      }, 100)
    }
  })
  // Links off the app open in the browser you use, not in here: YouTube itself,
  // a channel's site, Google's sign-in (which refuses embedded browsers anyway).
  // The app's own, opened anew (⌘-click, a middle click, shift-click), get a
  // tab or a window of this app's, as they would in a browser.
  wc.setWindowOpenHandler(({ url: opened, disposition }) => {
    // A card's link is YouTube's own (so a browser's middle click opens
    // YouTube); here it opens the app's page for that video or channel.
    const to = isAppUrl(opened) ? opened : appUrlForYouTube(opened) || opened
    if (isAppUrl(to)) {
      if (disposition === 'new-window') openWindow(to)
      else openTab(to, { frame: owner(), background: disposition === 'background-tab', after: tab })
    } else {
      openInBrowser(to)
    }
    return { action: 'deny' }
  })
  const keepInside = (e, to) => {
    if (isAppUrl(to) || links.isBundledDesktopFile(to, __dirname, ['status.html'])) return
    e.preventDefault()
    openInBrowser(to)
  }
  wc.on('will-navigate', keepInside)
  wc.on('will-redirect', keepInside)
  wc.on('context-menu', (_e, params) => showContextMenu(owner(), params, tab))
}

// Reloads of a page whose process died, before leaving it be.
const PAGE_RELOADS = 3

/** The page's own process died (out of memory, a crash in the video decoder):
 *  a blank tab. Load it again, unless it goes on dying. */
function pageGone(wc, tab, reason) {
  if (quitting || reason === 'clean-exit' || wc.isDestroyed()) return
  const now = Date.now()
  tab.died = [...(tab.died || []).filter((at) => now - at < 5 * 60 * 1000), now]
  console.error('page process gone:', reason, tab.url)
  if (tab.died.length <= PAGE_RELOADS) setTimeout(() => { if (!wc.isDestroyed()) wc.reload() }, 300)
}

/** A page that couldn't load because the backend was away. */
function retryFailed(tab) {
  const url = tab.failedUrl
  tab.failedUrl = null
  if (url && !tab.view.webContents.isDestroyed()) void tab.view.webContents.loadURL(url).catch(() => {})
}

/** Seen: a tab opened behind, come to at last, lets its video start. */
function markSeen(tab) {
  if (!tab.unseen) return
  tab.unseen = false
  const waiting = tab.waiting
  tab.waiting = []
  waiting.forEach((resolve) => resolve())
}

function selectTab(frame, tab) {
  if (frame.videoFull && frame.videoFull !== tab) {
    const vt = frame.videoFull
    frame.videoFull = null
    if (frame.enteredSimpleForVideo) {
      frame.enteredSimpleForVideo = false
      exitVideoSimpleFullScreen(frame)
    }
    if (!vt.view.webContents.isDestroyed()) {
      vt.view.webContents.send('video:fullscreen-exit')
      vt.view.webContents.executeJavaScript('if (document.fullscreenElement) document.exitFullscreen().catch(() => {})').catch(() => {})
    }
  }
  if (frame.active && frame.active !== tab && !frame.active.view.webContents.isDestroyed()) {
    // A picture of it as you leave it, for the tab overview.
    snapshot(frame.active)
    frame.active.view.setVisible(false)
  }
  keepOverviewOnTop(frame)
  frame.active = tab
  tab.view.setVisible(true)
  layout(frame)
  if (tab.lazy) { tab.lazy = false; void tab.view.webContents.loadURL(tab.url) }
  markSeen(tab)
  if (frame.win.isFocused()) (frame.overviewShown ? frame.overview : tab.view).webContents.focus()
  sendState(frame)
  saveSoon()
}

/** A page added or shown goes on top of the window's views: the overview,
 *  while it's open, stays above it. */
function keepOverviewOnTop(frame) {
  if (frame.overviewShown && frame.overview) frame.win.contentView.addChildView(frame.overview)
}

function closeContents(tab) {
  markSeen(tab)
  if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
}

/** Take a tab out of its window, leaving the rest as they were. Its page goes
 *  on, unless `destroy`. */
function detach(frame, tab, { destroy = false } = {}) {
  const index = frame.tabs.indexOf(tab)
  if (index < 0) return
  const wasShown = frame.active === tab
  if (frame.videoFull === tab) {
    frame.videoFull = null
    frame.enteredForVideo = false
    if (frame.enteredSimpleForVideo) {
      frame.enteredSimpleForVideo = false
      exitVideoSimpleFullScreen(frame)
    }
  }
  const next = tabsLib.afterCloseWithOpener(openerList(frame), index, frame.tabs.indexOf(frame.active))
  frame.tabs.splice(index, 1)
  // Tabs it opened take its opener, as in Chrome; it takes none with it.
  for (const t of frame.tabs) if (t.opener === tab) t.opener = tab.opener
  tab.opener = null
  frame.win.contentView.removeChildView(tab.view)
  if (destroy) closeContents(tab)
  if (frame.tabs.length === 0) {
    frame.active = null
  } else if (wasShown) {
    selectTab(frame, frame.tabs[next])
  } else {
    sendState(frame)
  }
}

function closeTab(frame, tab) {
  if (frame.tabs.length === 1) { frame.win.close(); return }
  remember({ kind: 'tab', url: tabUrl(tab) })
  detach(frame, tab, { destroy: true })
  saveSoon()
}

/** Move a tab, page and all, to `to` at `index`, shown there. A window left
 *  with no tabs closes, quietly: nothing was closed, only moved. */
function moveTab(tab, from, to, index, { activate = true, focus = true, keepEmpty = false } = {}) {
  const fromIndex = from.tabs.indexOf(tab)
  if (fromIndex < 0) return
  if (from === to) {
    const at = tabsLib.moveTarget(fromIndex, index, from.tabs.length)
    from.tabs.splice(fromIndex, 1)
    from.tabs.splice(at, 0, tab)
    sendState(from)
    saveSoon()
    return
  }
  detach(from, tab)
  tab.view.setVisible(false)
  to.tabs.splice(Math.max(0, Math.min(index, to.tabs.length)), 0, tab)
  to.win.contentView.addChildView(tab.view)
  ensureStrip(to)
  // Moved from the overview, it goes in quietly, behind the tab shown there.
  if (activate || !to.active) selectTab(to, tab)
  else { keepOverviewOnTop(to); sendState(to) }
  const overviewWasHere = from.overviewShown
  if (from.tabs.length === 0 && !keepEmpty) from.win.destroy()
  if (!to.win.isVisible() && !process.env.YTFEED_HIDDEN) {
    if (focus) to.win.show()
    else to.win.showInactive()
  }
  if (activate && focus && !process.env.YTFEED_HIDDEN) to.win.focus()
  // Its window gone with its last tab, the overview carries on in the other.
  if (overviewWasHere && from.win.isDestroyed()) void showOverview(to)
  saveSoon()
}

const TAB0_LEFT = 241 // traffic lights (78) + nav (4*26+3*2+6) + overview (36+8) + tab margin (3)
// Live cross-window drag state: `currentFrame` is whichever window currently
// holds `tab` — either a detached full window moving with the cursor, or
// another window's strip that `tab` has directly merged into (`hosted: true`).
let activeDrag = null // { sourceFrame, tab, fromIndex, currentFrame, hosted, singleSource }

function setIncoming(frame, info) {
  if (!frame?.strip || frame.win.isDestroyed()) return
  frame.strip.webContents.send('strip:incoming', info)
}

function isOverStrip(frame, screenX, screenY, padY = 18) {
  if (!frame || parked.has(frame) || !frame.strip || frame.win.isDestroyed() || !frame.win.isVisible()) return false
  const b = frame.win.getContentBounds()
  return screenX >= b.x && screenX < b.x + b.width &&
    screenY >= b.y - padY && screenY < b.y + STRIP_HEIGHT + padY
}

/** Another visible window whose tab strip is under (screenX, screenY). */
function findDropTarget(skipFrame, screenX, screenY, alsoSkip = null) {
  const ordered = [...frameList()].reverse()
  for (const other of ordered) {
    if (other === skipFrame || other === alsoSkip) continue
    if (isOverStrip(other, screenX, screenY)) return other
  }
  return null
}

/** Synchronous insertion index on `frame`'s strip for `localX`, so a direct
 *  merge lands cleanly near the pointer without an async race mid-drag. */
function roughInsertIndex(frame, localX) {
  const n = frame.tabs.length
  if (n === 0) return 0
  const avail = Math.max(120, frame.win.getContentBounds().width - TAB0_LEFT - 44)
  const step = Math.min(226, avail / n)
  return Math.max(0, Math.min(n, Math.round((localX - TAB0_LEFT) / step)))
}

function restoreFloatingWindow(frame) {
  if (!frame || frame.win.isDestroyed()) return
  frame.win.setIgnoreMouseEvents(false)
  frame.win.setAlwaysOnTop(false)
  frame.win.setOpacity(1)
}

function detachToFloatingWindow(tab, fromFrame, bounds, { keepEmpty = false } = {}) {
  const winFrame = createFrame({ bounds })
  winFrame.win.setAlwaysOnTop(true, 'floating')
  winFrame.win.setIgnoreMouseEvents(true)
  moveTab(tab, fromFrame, winFrame, 0, { activate: true, focus: false, keepEmpty })
  return winFrame
}

function endDragPreview() {
  const d = activeDrag
  activeDrag = null
  if (!d) return
  if (d.hosted) setIncoming(d.currentFrame, null)
  else restoreFloatingWindow(d.currentFrame)
  if (d.sourceFrame !== d.currentFrame && !d.sourceFrame.win.isDestroyed()) {
    restoreFloatingWindow(d.sourceFrame)
    if (d.sourceFrame.tabs.length === 0) d.sourceFrame.win.destroy()
  }
}

function handleDragMove(frame, id, screenX, screenY, grab, out) {
  // Pulled back onto the source window's strip: directly re-attach into the
  // source window so the user keeps reordering inside the original strip.
  if (!out) {
    if (activeDrag && activeDrag.sourceFrame === frame && activeDrag.tab.id === id) {
      const { tab, fromIndex, currentFrame, hosted } = activeDrag
      activeDrag = null
      if (hosted) setIncoming(currentFrame, null)
      else restoreFloatingWindow(currentFrame)
      if (currentFrame !== frame && !currentFrame.win.isDestroyed() && currentFrame.tabs.includes(tab)) {
        moveTab(tab, currentFrame, frame, fromIndex, { activate: true, focus: false })
      }
    }
    return
  }

  const x = Math.round(screenX - grab - TAB0_LEFT)
  const y = Math.round(screenY - STRIP_HEIGHT / 2)

  // Start cross-window drag state on the first `out` frame.
  if (!activeDrag) {
    const tab = frame.tabs.find((t) => t.id === id)
    if (!tab) return
    const fromIndex = frame.tabs.indexOf(tab)
    if (frame.tabs.length === 1) {
      // A 1-tab window is already its own full window: move it directly.
      frame.win.setAlwaysOnTop(true, 'floating')
      frame.win.setOpacity(0.95)
      activeDrag = { sourceFrame: frame, tab, fromIndex, currentFrame: frame, hosted: false, singleSource: true }
    } else {
      const b = frame.win.getBounds()
      const detached = detachToFloatingWindow(tab, frame, { x, y, width: b.width, height: b.height })
      activeDrag = { sourceFrame: frame, tab, fromIndex, currentFrame: detached, hosted: false, singleSource: false }
    }
  }

  if (activeDrag.tab.id !== id) return
  const { tab, sourceFrame, singleSource } = activeDrag

  // Already directly merged into another window's strip: keep sliding live
  // inside it while over its strip, or detach back into a full window once
  // pulled clear of its edge.
  if (activeDrag.hosted) {
    const host = activeDrag.currentFrame
    if (isOverStrip(host, screenX, screenY, 26)) {
      const localX = Math.round(screenX - host.win.getContentBounds().x)
      setIncoming(host, { id: tab.id, x: localX, grab })
      return
    }
    // Pulled back out of the target window -> full window under the cursor again.
    setIncoming(host, null)
    activeDrag.hosted = false
    if (singleSource && !sourceFrame.win.isDestroyed() && sourceFrame.tabs.length === 0) {
      moveTab(tab, host, sourceFrame, 0, { activate: true, focus: false })
      sourceFrame.win.setIgnoreMouseEvents(false)
      sourceFrame.win.setAlwaysOnTop(true, 'floating')
      sourceFrame.win.setPosition(x, y)
      sourceFrame.win.setOpacity(0.95)
      activeDrag.currentFrame = sourceFrame
    } else {
      const b = host.win.getBounds()
      activeDrag.currentFrame = detachToFloatingWindow(tab, host, { x, y, width: b.width, height: b.height })
    }
    return
  }

  // Currently dragging a floating full window: if it reaches another window's
  // tab strip, merge directly into that window right away (Chrome-style).
  const floating = activeDrag.currentFrame
  if (floating.win.isDestroyed()) return
  const other = findDropTarget(floating, screenX, screenY, singleSource ? null : sourceFrame)
  if (other) {
    const b = other.win.getContentBounds()
    const localX = Math.round(screenX - b.x)
    const idx = roughInsertIndex(other, localX)
    const keepSourceAlive = floating === sourceFrame
    if (keepSourceAlive) {
      // Keep the 1-tab source window alive (invisible) so its strip holds
      // pointer capture until mouseup.
      sourceFrame.win.setAlwaysOnTop(false)
      sourceFrame.win.setIgnoreMouseEvents(true)
      sourceFrame.win.setOpacity(0)
    } else {
      restoreFloatingWindow(floating)
    }
    moveTab(tab, floating, other, idx, { activate: true, focus: false, keepEmpty: keepSourceAlive })
    if (!process.env.YTFEED_HIDDEN) other.win.moveTop?.()
    activeDrag.currentFrame = other
    activeDrag.hosted = true
    setIncoming(other, { id: tab.id, x: localX, grab })
    return
  }

  floating.win.setPosition(x, y)
}

/** A tab dropped away from its strip: if it directly merged into another
 *  window, commit its final slot there; otherwise leave its detached full
 *  window right under the pointer and focus it. */
async function dropTab(frame, id, screenX, screenY, grab) {
  const dragged = activeDrag && activeDrag.tab.id === id ? activeDrag : null
  if (!dragged) {
    const tab = frame.tabs.find((t) => t.id === id)
    if (!tab) { endDragPreview(); return }
    const other = findDropTarget(frame, screenX, screenY)
    if (other) {
      const b = other.win.getContentBounds()
      const at = await other.strip.webContents
        .executeJavaScript(`window.ytfeedStripIndexAt(${Math.round(screenX - b.x)})`)
        .catch(() => other.tabs.length)
      moveTab(tab, frame, other, Number.isInteger(at) ? at : other.tabs.length)
      return
    }
    const x = Math.round(screenX - grab - TAB0_LEFT)
    const y = Math.round(screenY - STRIP_HEIGHT / 2)
    if (frame.tabs.length === 1) { frame.win.setPosition(x, y); return }
    const b = frame.win.getBounds()
    const to = createFrame({ bounds: { x, y, width: b.width, height: b.height } })
    moveTab(tab, frame, to, 0)
    return
  }

  activeDrag = null
  const { tab, sourceFrame, currentFrame, hosted } = dragged
  if (hosted && !currentFrame.win.isDestroyed()) {
    const finalIndex = await currentFrame.strip.webContents
      .executeJavaScript('window.ytfeedHostedTarget?.()')
      .catch(() => null)
    setIncoming(currentFrame, null)
    if (Number.isInteger(finalIndex)) moveTab(tab, currentFrame, currentFrame, finalIndex)
    if (!process.env.YTFEED_HIDDEN) currentFrame.win.focus()
  } else if (!currentFrame.win.isDestroyed()) {
    restoreFloatingWindow(currentFrame)
    const x = Math.round(screenX - grab - TAB0_LEFT)
    const y = Math.round(screenY - STRIP_HEIGHT / 2)
    currentFrame.win.setPosition(x, y)
    if (!process.env.YTFEED_HIDDEN) currentFrame.win.focus()
  }
  if (sourceFrame !== currentFrame && !sourceFrame.win.isDestroyed()) {
    restoreFloatingWindow(sourceFrame)
    if (sourceFrame.tabs.length === 0) sourceFrame.win.destroy()
    else sendState(sourceFrame)
  }
}

function remember(entry) {
  closed.push(entry)
  if (closed.length > MAX_CLOSED) closed.shift()
}

/** The app's own address for a YouTube video or channel, or null. */
function appUrlForYouTube(url) {
  const p = links.youtubePath(url)
  return p && running ? running.url + p : null
}

/** An address in the app, from a path or a full URL of it. */
function appUrl(to) {
  if (!running) return null
  return isAppUrl(to) ? to : running.url + (to === '/' ? '' : to)
}

function park(frame) {
  parked.add(frame)
  frame.win.hide()
  saveSoon()
}

function bringBack(frame) {
  parked.delete(frame)
  if (process.env.YTFEED_HIDDEN) return  // a test run: everything stays hidden
  if (frame.win.isMinimized()) frame.win.restore()
  frame.win.show()
  frame.win.focus()
}

/**
 * Open `to` in a new tab.
 *   frame       the window to open it in (default: the one you're in)
 *   background  behind the tab shown (a ⌘-click), its video waiting
 *   atEnd       last in the strip (⌘T), rather than after the tab shown
 *   after       the tab it was opened from, if not the one shown: beside it
 * With every window closed, the one put away comes back with it.
 */
function openTab(to, { frame = null, background = false, atEnd = false, after = null } = {}) {
  const url = appUrl(to)
  if (!url) return null
  let f = frame || currentFrame()
  if (!f) f = createFrame()
  if (parked.has(f) || !anyOpen()) { bringBack(f); background = false }
  // A tab you'll look at: the overview makes way for it.
  if (!background && f.overviewShown) hideOverview(f, { focusPage: false })
  // Its opener: the page the link was on, or for ⌘T the tab you were in,
  // so closing it goes back there, as in Chrome. Where it goes, as in Chrome
  // too: ⌘T last; a link opened in front right after its page; one opened
  // behind after the others already opened from that page.
  const opener = after && f.tabs.includes(after) ? after : f.active
  const index = atEnd || !opener ? f.tabs.length
    : background ? tabsLib.linkInsertIndex(openerList(f), opener.id)
    : f.tabs.indexOf(opener) + 1
  const tab = addTab(f, { url, index, activate: !background, opener })
  return tab
}

function openerList(frame) {
  return frame.tabs.map((t) => ({ id: t.id, opener: t.opener ? t.opener.id : null }))
}

/** Forget every opener in the window: you went to an unrelated tab. */
function forgetOpeners(frame) {
  for (const t of frame.tabs) t.opener = null
}

/** Shown because you chose it (a click on the strip, ⌘1–9, next and
 *  previous): leaving the family of tabs you were in forgets the openers. */
function chooseTab(frame, tab) {
  if (frame.overviewShown) hideOverview(frame, { focusPage: false })
  if (frame.active && frame.active !== tab &&
      !tabsLib.keepsOpeners(openerList(frame), frame.active.id, tab.id)) forgetOpeners(frame)
  selectTab(frame, tab)
}

/** Open `to` in a window of its own. */
function openWindow(to) {
  const url = appUrl(to)
  if (!url) return null
  if (!anyOpen() && frameList().length) return openTab(to)
  const f = createFrame()
  const tab = addTab(f, { url })
  if (!process.env.YTFEED_HIDDEN) f.win.focus()
  return tab
}

/** The Dock icon, the menu bar's Open, a second launch: the window you were
 *  in comes forward, or the one put away, as it was. */
function showWindow() {
  let f = currentFrame()
  if (!f) {
    f = createFrame()
    addTab(f, { url: running ? running.url : null })
  }
  bringBack(f)
}

/** File → Reopen Closed Tab: the last tab closed, or the last window. */
function reopenClosed() {
  const last = closed.pop()
  if (!last) return
  if (last.kind === 'tab') { openTab(last.url); return }
  const f = createFrame({ bounds: last.bounds })
  last.tabs.forEach((t, i) => addTab(f, { url: t.url, title: t.title, icon: t.icon, lazy: i > 0, activate: i === 0, index: i }))
  if (!process.env.YTFEED_HIDDEN) f.win.focus()
}

/** The tab shown in the window you're in. */
function activeTab() {
  const f = currentFrame()
  return f && f.active ? { frame: f, tab: f.active } : null
}

function withActive(fn) {
  const at = activeTab()
  if (at && !at.tab.view.webContents.isDestroyed()) fn(at.tab.view.webContents, at)
}

/** The window's first tab, once the app is up in it: the starting screen
 *  and the setup step before it are nothing to go back to. */
function forgetStart(tab) {
  const wc = tab && tab.view.webContents
  if (wc && !wc.isDestroyed()) {
    wc.navigationHistory.clear()
    const at = tabOfContents(wc)
    if (at) sendState(at.frame)
  }
}

/** Where one page back (-1) or forward (1) is in the tab's history, or -1 when
 *  there's none, or it isn't the app's. */
function historyTarget(wc, by) {
  const urls = wc.navigationHistory.getAllEntries().map((e) => e.url)
  const to = tabsLib.historyStep(urls, wc.navigationHistory.getActiveIndex(), by)
  return to >= 0 && isAppUrl(urls[to]) ? to : -1
}

function stepHistory(wc, by) {
  const to = historyTarget(wc, by)
  if (to >= 0) wc.navigationHistory.goToIndex(to)
  return to >= 0
}

/** Back, forward, reload, and home in the tab shown: in `frame`, or the window
 *  you're in. Only to the app's own pages. When there is no earlier page in
 *  the tab's history and we aren't already on the homepage, Back returns to
 *  the homepage in place. */
function goBack(frame) {
  navLog('back', frame ? 'swipe' : 'menu')
  const f = frame && frame.win ? frame : currentFrame()
  const wc = shownContents(f)
  if (!wc) return
  if (f && f.overviewShown) hideOverview(f, { focusPage: false })
  if (stepHistory(wc, -1)) return
  const current = wc.getURL()
  if (isAppUrl(current)) {
    try {
      if (new URL(current).pathname !== '/') wc.send('nav:home', { replace: true })
    } catch { /* ignore */ }
  }
}
function goForward(frame) {
  navLog('forward', frame ? 'swipe' : 'menu')
  const f = frame && frame.win ? frame : currentFrame()
  const wc = shownContents(f)
  if (!wc) return
  if (f && f.overviewShown) hideOverview(f, { focusPage: false })
  stepHistory(wc, 1)
}
function reloadTab(frame) {
  const f = frame && frame.win ? frame : currentFrame()
  const wc = shownContents(f)
  if (!wc) return
  if (f && f.overviewShown) hideOverview(f, { focusPage: false })
  wc.reload()
}
function goHome(frame) {
  const f = frame && frame.win ? frame : currentFrame()
  const wc = shownContents(f)
  if (!wc) return
  if (f && f.overviewShown) hideOverview(f, { focusPage: false })
  if (isAppUrl(wc.getURL())) wc.send('nav:home', { replace: false })
  else if (running) void wc.loadURL(running.url)
}
function shownContents(frame) {
  const f = frame && frame.win ? frame : currentFrame()
  const wc = f && f.active ? f.active.view.webContents : null
  return wc && !wc.isDestroyed() ? wc : null
}
// For finding out how a mouse's back button arrives (YTFEED_DEBUG_NAV=1).
function navLog(...what) {
  if (process.env.YTFEED_DEBUG_NAV) console.log('nav:', ...what)
}

/** ⌘1–9, and the next and previous tab. */
function selectNumber(n) {
  const f = currentFrame()
  if (!f) return
  const i = tabsLib.indexForNumber(n, f.tabs.length)
  if (i >= 0) chooseTab(f, f.tabs[i])
}
function selectNeighbour(dir) {
  const f = currentFrame()
  if (!f || f.tabs.length < 2) return
  chooseTab(f, f.tabs[tabsLib.neighbour(f.tabs.indexOf(f.active), f.tabs.length, dir)])
}

function moveToNewWindow(frame, tab) {
  if (frame.tabs.length < 2) return
  const to = createFrame()
  moveTab(tab, frame, to, 0)
}

function showContextMenu(frame, params, source = null) {
  const items = menus.contextMenuItems(params, isAppUrl, appUrlForYouTube).map((item) => {
    if (!item.action) return item
    const click = {
      'open-tab': () => openTab(item.url, { frame, background: true, after: source }),
      'open-window': () => openWindow(item.url),
      'open-browser': () => openInBrowser(item.url),
      'copy-link': () => clipboard.writeText(item.url),
    }[item.action]
    return { label: item.label, click }
  })
  if (items.length) Menu.buildFromTemplate(items).popup({ window: frame.win })
}

/** A tab's own menu, from a right-click on it in the strip. */
function showTabMenu(frame, tab) {
  const wc = tab.view.webContents
  const others = frame.tabs.filter((t) => t !== tab)
  Menu.buildFromTemplate([
    { label: 'New Tab', click: () => openTab('/', { frame }) },
    { type: 'separator' },
    { label: 'Reload', click: () => { if (tab.lazy) selectTab(frame, tab); else wc.reload() } },
    { label: 'Duplicate', click: () => addTab(frame, { url: tabUrl(tab), index: frame.tabs.indexOf(tab) + 1 }) },
    { label: wc.isAudioMuted() ? 'Unmute Tab' : 'Mute Tab', enabled: !process.env.YTFEED_SILENT, click: () => { wc.setAudioMuted(!wc.isAudioMuted()); sendState(frame) } },
    { type: 'separator' },
    { label: 'Move Tab to New Window', enabled: frame.tabs.length > 1, click: () => moveToNewWindow(frame, tab) },
    { type: 'separator' },
    { label: 'Close Tab', click: () => closeTab(frame, tab) },
    { label: 'Close Other Tabs', enabled: others.length > 0, click: () => others.forEach((t) => closeTab(frame, t)) },
  ]).popup({ window: frame.win })
}

// ── All tabs at a glance ────────────────────────────────────────────────────
//
// The strip's grid button (and ⇧⌘\) lays every window's tabs out as cards
// over the page: the app's own page (/tab-overview, in the frontend) in a
// view of its own, asking for the tabs through preload.js. A video's tab is
// its card from the feed; any other, a picture of the page as you last saw
// it. A click on a card goes to that tab, in whichever window it is.

const SHOT_WIDTH = 480

/** A picture of a tab's page, kept for the overview. Only of the app's own
 *  pages, and only when there is something drawn. */
function snapshot(tab) {
  const wc = tab.view.webContents
  if (tab.lazy || wc.isDestroyed() || !isAppUrl(wc.getURL())) return Promise.resolve()
  return wc.capturePage().then((img) => {
    if (img.isEmpty()) return
    const small = img.resize({ width: SHOT_WIDTH, quality: 'good' })
    tab.shot = 'data:image/jpeg;base64,' + small.toJPEG(72).toString('base64')
  }, () => {})
}

function overviewOf(wc) {
  return frameList().find((f) => f.overview && f.overview.webContents === wc) || null
}

function ensureOverview(frame) {
  if (frame.overview) return frame.overview
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  })
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#ffffff')
  view.setVisible(false)
  frame.overview = view
  frame.win.contentView.addChildView(view)
  const wc = view.webContents
  watchCmdHold(wc, () => overviewOf(wc))
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  const keepOverview = (e, to) => {
    if (!links.isOverviewUrl(to, isAppUrl)) e.preventDefault()
  }
  wc.on('will-navigate', keepOverview)
  wc.on('will-redirect', keepOverview)
  void wc.loadURL(`${running.url}/tab-overview`)
  return view
}

async function showOverview(frame) {
  if (!running || !ready || frame.videoFull) return
  if (frame.active) await snapshot(frame.active)
  const view = ensureOverview(frame)
  // Over the page, under nothing: last added is on top.
  frame.win.contentView.addChildView(view)
  frame.overviewShown = true
  layout(frame)
  view.webContents.send('overview:changed')
  view.webContents.focus()
  sendState(frame)
}

function hideOverview(frame, { focusPage = true } = {}) {
  if (!frame.overviewShown) return
  frame.overviewShown = false
  layout(frame)
  if (focusPage && frame.active && frame.win.isFocused()) frame.active.view.webContents.focus()
  sendState(frame)
}

function toggleOverview(frame) {
  if (!frame) return
  if (frame.overviewShown) hideOverview(frame)
  else void showOverview(frame)
}

// Holding ⌘ on its own for a moment, as a long press: the overview opens, or
// closes if it's open. Anything else while it's held (another key, a click,
// a scroll, going to another app) makes it the start of something else.
const CMD_HOLD_MS = 600
let cmdHoldTimer = null

function cancelCmdHold() {
  clearTimeout(cmdHoldTimer)
  cmdHoldTimer = null
}

/** Watch a page of a window (a tab's, the strip, the overview) for ⌘ held. */
function watchCmdHold(wc, frameOf) {
  wc.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'Meta' && !input.isAutoRepeat && !input.shift && !input.alt && !input.control) {
      cancelCmdHold()
      cmdHoldTimer = setTimeout(() => {
        cmdHoldTimer = null
        const frame = frameOf()
        if (frame && !frame.win.isDestroyed() && (frame.win.isFocused() || process.env.YTFEED_HIDDEN)) toggleOverview(frame)
      }, CMD_HOLD_MS)
    } else if (input.type === 'keyDown' || (input.type === 'keyUp' && input.key === 'Meta')) {
      cancelCmdHold()
    }
  })
  wc.on('input-event', (_e, ev) => {
    if (ev.type === 'mouseDown' || ev.type === 'mouseWheel' || ev.type === 'gestureScrollBegin') cancelCmdHold()
  })
}

let overviewTimer = null
/** Tell every overview on screen that the tabs changed (soon, once). */
function overviewsChanged() {
  clearTimeout(overviewTimer)
  overviewTimer = setTimeout(() => {
    for (const f of frameList()) {
      if (f.overviewShown && f.overview && !f.overview.webContents.isDestroyed()) f.overview.webContents.send('overview:changed')
    }
  }, 120)
}

/** The tabs as the overview shows them: the window it's in first. */
function overviewList(frame) {
  const others = frameList().filter((f) => f !== frame && !parked.has(f))
  return {
    windows: [frame, ...others].map((f) => ({
      id: f.win.id,
      current: f === frame,
      tabs: f.tabs.map((t) => {
        let pathName = ''
        try { pathName = new URL(tabUrl(t)).pathname } catch { /* not loaded */ }
        return {
          id: t.id, title: t.title, path: pathName, icon: t.icon || '', shot: t.shot || '',
          active: f.active === t, audible: !!t.audible, loaded: !t.lazy,
        }
      }),
    })),
  }
}

function overviewBridge() {
  const from = (e) => {
    const frame = overviewOf(e.sender)
    if (!frame || !isAppUrl(e.senderFrame?.url || '')) throw new Error('not the tab overview')
    return frame
  }
  ipcMain.handle('overview:list', (e) => overviewList(from(e)))
  ipcMain.handle('overview:select', (e, id) => {
    const frame = from(e)
    const at = findTab(id)
    if (!at) return
    hideOverview(frame, { focusPage: false })
    chooseTab(at.frame, at.tab)
    if (at.frame !== frame) bringBack(at.frame)
    else at.tab.view.webContents.focus()
  })
  ipcMain.handle('overview:close', (e, id) => {
    const frame = from(e)
    const at = findTab(id)
    if (!at) return
    closeTab(at.frame, at.tab)
    // Still managing the tabs: the overview keeps the keyboard.
    if (frame.overviewShown && !frame.win.isDestroyed()) frame.overview.webContents.focus()
  })
  ipcMain.handle('overview:hide', (e) => hideOverview(from(e)))
  ipcMain.handle('overview:open', (e, rawPath, opts = {}) => {
    const frame = from(e)
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) return
    const background = !!opts?.background
    if (!background) {
      // If a tab is already open on this exact path, jump straight to it.
      for (const f of frameList()) {
        const hit = f.tabs.find((t) => {
          try { return new URL(tabUrl(t)).pathname === rawPath } catch { return false }
        })
        if (hit) {
          hideOverview(frame, { focusPage: false })
          chooseTab(f, hit)
          if (f !== frame) bringBack(f)
          else hit.view.webContents.focus()
          return
        }
      }
    }
    openTab(rawPath, { frame, background, atEnd: true })
    if (background && frame.overviewShown && !frame.win.isDestroyed()) {
      frame.overview.webContents.focus()
    }
  })
  // A card dragged in the overview: before the tab now at `index` in the
  // window `windowId` (its own included), or into a new window (null).
  ipcMain.handle('overview:move', (e, id, windowId, index) => {
    from(e)
    const at = findTab(id)
    if (!at) return
    if (windowId == null) {
      if (at.frame.tabs.length < 2) return
      const to = createFrame()
      moveTab(at.tab, at.frame, to, 0, { activate: false })
      return
    }
    const to = frameList().find((f) => f.win.id === windowId && !parked.has(f))
    if (!to || !Number.isInteger(index)) return
    if (to === at.frame) {
      const fromIndex = at.frame.tabs.indexOf(at.tab)
      if (index === fromIndex || index === fromIndex + 1) return
    }
    moveTab(at.tab, at.frame, to, index, { activate: false })
  })
}

/** What the tab strip asks (strip-preload.js), only from a strip. */
function stripBridge() {
  const on = (channel, fn) => ipcMain.on(channel, (e, ...args) => {
    const frame = frameOfStrip(e.sender)
    if (!frame) return
    fn(frame, ...args)
  })
  const tabIn = (frame, id) => frame.tabs.find((t) => t.id === id)
  on('strip:ready', (frame) => sendState(frame))
  on('strip:select', (frame, id) => { const t = tabIn(frame, id); if (t) chooseTab(frame, t) })
  on('strip:close', (frame, id) => { const t = tabIn(frame, id); if (t) closeTab(frame, t) })
  on('strip:new', (frame) => openTab('/', { frame, atEnd: true }))
  on('strip:overview', (frame) => toggleOverview(frame))
  on('strip:back', (frame) => goBack(frame))
  on('strip:forward', (frame) => goForward(frame))
  on('strip:reload', (frame) => reloadTab(frame))
  on('strip:home', (frame) => goHome(frame))
  on('strip:move', (frame, id, index) => {
    const t = tabIn(frame, id)
    if (t && Number.isInteger(index)) moveTab(t, frame, frame, index)
  })
  on('strip:drop', (frame, id, x, y, grab) => {
    if ([x, y, grab].every(Number.isFinite)) void dropTab(frame, id, x, y, grab)
    else endDragPreview()
  })
  on('strip:drag-move', (frame, id, x, y, grab, out, width) => {
    if ([x, y, grab].every(Number.isFinite)) {
      handleDragMove(frame, id, x, y, grab, !!out, Number.isFinite(width) ? width : 220)
    }
  })
  on('strip:drag-end', () => endDragPreview())
  on('strip:menu', (frame, id) => { const t = tabIn(frame, id); if (t) showTabMenu(frame, t) })
  on('strip:mute', (frame, id) => {
    const t = tabIn(frame, id)
    if (!t || process.env.YTFEED_SILENT) return
    t.view.webContents.setAudioMuted(!t.view.webContents.isAudioMuted())
    sendState(frame)
  })
}

/** For the smoke run (a hidden, throwaway install): the windows and tabs as
 *  the strip has them, and what a click or drag on it does. */
function testHooks() {
  const pathOf = (t) => { try { return new URL(tabUrl(t)).pathname } catch { return '' } }
  globalThis.ytfeedTabs = {
    windows: () => frameList().map((f) => ({
      visible: f.win.isVisible(),
      parked: parked.has(f),
      active: f.tabs.indexOf(f.active),
      tabs: f.tabs.map((t) => ({ id: t.id, path: pathOf(t), url: tabUrl(t), unseen: t.unseen, lazy: t.lazy })),
      strip: !!f.strip,
    })),
    focus: (w) => { lastFocused = frameList()[w] },
    closeTab: (id) => { const at = findTab(id); if (at) closeTab(at.frame, at.tab) },
    closeWindow: (w) => frameList()[w]?.win.close(),
    select: (id) => { const at = findTab(id); if (at) chooseTab(at.frame, at.tab) },
    openers: (w) => openerList(frameList()[w]),
    overview: (w) => ({ shown: frameList()[w].overviewShown, list: overviewList(frameList()[w]) }),
    winId: (w) => frameList()[w].win.id,
    move: (id, w, index) => { const at = findTab(id); if (at) moveTab(at.tab, at.frame, frameList()[w], index) },
    toNewWindow: (id) => { const at = findTab(id); if (at) moveToNewWindow(at.frame, at.tab) },
    stripState: (w) => stateOf(frameList()[w]),
    save: saveSession,
  }
}

// ── Tabs kept between launches ──────────────────────────────────────────────

const SESSION_FILE = () => path.join(app.getPath('userData'), 'tabs.json')
let saveTimer = null

function saveSoon() {
  if (!ready) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(saveSession, 400)
}

function saveSession() {
  clearTimeout(saveTimer)
  if (!ready) return
  // The window you're in first: it comes back in front.
  const order = frameList().sort((a, b) => (a === lastFocused ? -1 : b === lastFocused ? 1 : 0))
  const data = tabsLib.serializeSession(order.map((f) => ({
    bounds: f.preSimpleBounds || f.win.getNormalBounds(),
    active: f.tabs.indexOf(f.active),
    tabs: f.tabs.map((t) => ({ url: tabUrl(t), title: t.title, icon: t.icon })),
  })), isAppUrl)
  try { fs.writeFileSync(SESSION_FILE(), JSON.stringify(data)) } catch (e) { console.error('tabs:', e) }
}

/** The windows and tabs kept from last time, with the app's address now (the
 *  port can move between launches). */
function readSession() {
  let raw
  try { raw = fs.readFileSync(SESSION_FILE(), 'utf8') } catch { return [] }
  let data
  try { data = JSON.parse(raw) } catch { return [] }
  // Saved under whatever port the app had then: same app, same pages.
  const rebase = (u) => { try { const x = new URL(u); return running.url + x.pathname + x.search + x.hash } catch { return u } }
  if (data && Array.isArray(data.windows)) {
    for (const w of data.windows) if (w && Array.isArray(w.tabs)) for (const t of w.tabs) if (t && typeof t.url === 'string' && /^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(t.url)) {
      t.url = rebase(t.url)
      if (typeof t.icon === 'string' && /^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(t.icon)) t.icon = rebase(t.icon)
    }
  }
  return tabsLib.parseSession(data, isAppUrl)
}

/** Bring back last time's windows: the first into the window the app started
 *  in, its shown tab loaded and the rest when you come to them. */
function restoreSession(windows) {
  windows.forEach((w, n) => {
    const f = n === 0 ? firstFrame : createFrame({ bounds: w.bounds })
    if (n === 0 && w.bounds) f.win.setBounds(w.bounds)
    const startTab = n === 0 ? f.tabs[0] : null
    w.tabs.forEach((t, i) => {
      if (startTab && i === w.active) {
        // The window's starting tab becomes the one shown: no second page.
        startTab.title = t.title || startTab.title
        startTab.url = t.url
        const at = f.tabs.indexOf(startTab)
        f.tabs.splice(at, 1)
        f.tabs.splice(Math.min(i, f.tabs.length), 0, startTab)
        void startTab.view.webContents.loadURL(t.url).then(() => forgetStart(startTab), () => {})
        return
      }
      addTab(f, { url: t.url, title: t.title, icon: t.icon, lazy: i !== w.active, activate: false, index: i })
    })
    const shown = f.tabs[w.active] || f.tabs[0]
    if (shown) selectTab(f, shown)
  })
}

/** Open a ytfeed:// link: on the page it names, in a new tab of the window
 *  you were in (or the window put away), and the app comes forward. One that
 *  arrives while the app is still starting (it's what started it) waits for
 *  the first page and opens after it. */
function openLink(url) {
  const target = links.pathFor(url)
  if (target === null) return
  if (!ready) { pendingPath = target; return }
  if (target === '/') showWindow()
  else openTab(target)
  // From another app's click (the extension, in Chrome), so take the focus.
  app.focus({ steal: true })
}

/** The starting screen, or why the app stopped, in a window's page. */
function showStatus(message, detail = '', frame = firstFrame) {
  const f = frame || createFrame()
  const tab = f.active || addTab(f)
  if (!f.win.isVisible() && !parked.has(f) && !process.env.YTFEED_HIDDEN) f.win.show()
  return tab.view.webContents.loadFile(path.join(__dirname, 'status.html'), { query: { message, detail } })
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'))
  icon.setTemplateImage(true)
  tray = new Tray(icon)
  tray.setToolTip('YT Feed')
  buildTrayMenu()
}

/** The app menu at the top left: macOS's usual one, with the update item where
 *  Mac apps keep it, under the app's name. Follows the updater's state too. */
function buildAppMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        ...updateMenuItems().filter((item) => item.type !== 'separator'),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { id: 'new-tab', label: 'New Tab', accelerator: 'Command+T', click: () => openTab('/', { atEnd: true }) },
        { id: 'new-window', label: 'New Window', accelerator: 'Command+N', click: () => openWindow('/') },
        { type: 'separator' },
        { id: 'reopen-tab', label: 'Reopen Closed Tab', accelerator: 'Shift+Command+T', click: reopenClosed },
        { type: 'separator' },
        { id: 'close-tab', label: 'Close Tab', accelerator: 'Command+W', click: () => { const at = activeTab(); if (at) closeTab(at.frame, at.tab) } },
        { id: 'close-window', label: 'Close Window', accelerator: 'Shift+Command+W', click: () => currentFrame()?.win.close() },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Back', accelerator: 'Command+[', click: () => goBack() },
        { label: 'Forward', accelerator: 'Command+]', click: () => goForward() },
        { type: 'separator' },
        { label: 'Reload', accelerator: 'Command+R', click: () => withActive((wc) => wc.reload()) },
        { label: 'Force Reload', accelerator: 'Shift+Command+R', click: () => withActive((wc) => wc.reloadIgnoringCache()) },
        { label: 'Developer Tools', accelerator: 'Alt+Command+I', click: () => withActive((wc) => wc.toggleDevTools()) },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      role: 'windowMenu',
      submenu: [
        { role: 'minimize' }, { role: 'zoom' },
        { type: 'separator' },
        // As in Safari and Chrome: ⇧⌘[ and ⇧⌘] (or ⌃⇥ and ⌃⇧⇥) step
        // through the tabs, and ⌘1–8 pick one, ⌘9 the last.
        { id: 'prev-tab', label: 'Show Previous Tab', accelerator: 'Shift+Command+[', click: () => selectNeighbour(-1) },
        { id: 'next-tab', label: 'Show Next Tab', accelerator: 'Shift+Command+]', click: () => selectNeighbour(1) },
        { label: 'Show Previous Tab', accelerator: 'Control+Shift+Tab', visible: false, click: () => selectNeighbour(-1) },
        { label: 'Show Next Tab', accelerator: 'Control+Tab', visible: false, click: () => selectNeighbour(1) },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
          id: `tab-${n}`, label: n === 9 ? 'Show Last Tab' : `Show Tab ${n}`, accelerator: `Command+${n}`, visible: false, click: () => selectNumber(n),
        })),
        { label: 'Move Tab to New Window', click: () => { const at = activeTab(); if (at) moveToNewWindow(at.frame, at.tab) } },
        { id: 'show-all-tabs', label: 'Show All Tabs', accelerator: 'Shift+Command+\\', click: () => toggleOverview(currentFrame()) },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]))
}

/** The menu-bar menu. */
function buildTrayMenu() {
  buildAppMenu()
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open YT Feed', click: showWindow },
    { type: 'separator' },
    { label: 'Show Data Folder', click: () => void shell.openPath(HOME) },
    { label: 'Show Logs', click: () => void shell.openPath(services.layout(HOME).logs) },
    { type: 'separator' },
    { label: 'Quit YT Feed', accelerator: 'Command+Q', click: () => app.quit() },
  ]))
}

function restartToUpdate() {
  relaunchAfterQuit = true
  app.quit()
}

/** Restart as the version before this one (updates.js, goBack). */
async function goBackAVersion() {
  await updater.goBack()
  restartToUpdate()
}

/** The app can't run: said in the window, and if an update brought this
 *  version, going back is offered. */
async function offerGoingBack() {
  if (quitting || !updater?.previous) return
  const { name } = updater.previous
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: `Go back to YT Feed ${name}?`,
    detail: `YT Feed ${versionName()} isn't working. Your library stays as it is.`,
    buttons: [`Go Back to ${name}`, 'Not Now'], cancelId: 1,
  })
  if (response !== 0) return
  await goBackAVersion().catch((e) => dialog.showErrorBox(`Couldn't go back to ${name}`, String(e && e.message ? e.message : e)))
}

function updateMenuItems() {
  if (!updater) return []
  const s = updater.state
  if (s.phase === 'ready') return [{ label: `Restart to Update to ${s.name}`, click: restartToUpdate }, { type: 'separator' }]
  if (s.phase === 'available') {
    return [{ label: `Download YT Feed ${s.name}…`, click: () => void shell.openExternal(updates.RELEASES) }, { type: 'separator' }]
  }
  if (s.phase === 'downloading') return [{ label: `Downloading YT Feed ${s.name}…`, enabled: false }, { type: 'separator' }]
  return [{ label: 'Check for Updates…', enabled: s.phase !== 'checking', click: () => void checkForUpdates() }, { type: 'separator' }]
}

/** "Check for Updates…": the same check, with an answer either way. */
async function checkForUpdates(anyway = false) {
  const s = await updater.check({ anyway })
  if (s.phase === 'ready') return // the notification and the menu say so
  if (s.phase === 'available') {
    const { response } = await dialog.showMessageBox({
      message: `YT Feed ${s.name} is out.`,
      detail: 'This copy can\'t update itself where it is. Download the new one and drag it to Applications.',
      buttons: ['Download', 'Later'],
    })
    if (response === 0) void shell.openExternal(updates.RELEASES)
  } else if (s.phase === 'skipped') {
    const { response } = await dialog.showMessageBox({
      message: `YT Feed ${s.name} is the version you went back from.`,
      detail: 'The next one installs as usual.',
      buttons: ['OK', `Update to ${s.name}`], cancelId: 0,
    })
    if (response === 1) await checkForUpdates(true)
  } else if (s.phase === 'error') {
    await dialog.showMessageBox({ type: 'warning', message: 'Couldn\'t check for updates.', detail: s.error })
  } else {
    await dialog.showMessageBox({ message: 'YT Feed is up to date.', detail: `You have version ${app.getVersion()}.` })
  }
}

/** The version as releases name it: 2026.12.17-3 is 2026.12.17.3. */
function versionName() {
  return app.getVersion().replace('-', '.')
}

/** What preload.js lets the page ask: only the app's own page gets an answer. */
function appBridge() {
  const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
    if (!isAppUrl(e.senderFrame?.url || '')) throw new Error('not the app')
    return fn(...args)
  })
  handle('app:info', () => ({
    version: versionName(), updates: updater ? updater.state : null, previous: updater?.previous?.name ?? null,
  }))
  handle('updates:check', (anyway) => (updater ? updater.check({ anyway: anyway === true }) : null))
  handle('updates:go-back', () => { if (updater) return goBackAVersion() })
  handle('updates:restart', () => { if (updater?.state.phase === 'ready') restartToUpdate() })
  handle('updates:download-page', () => { void shell.openExternal(updates.RELEASES) })
  ipcMain.handle('folder:choose', async (e) => {
    if (!isAppUrl(e.senderFrame?.url || '')) throw new Error('not the app')
    const at = tabOfContents(e.sender)
    const opts = { properties: ['openDirectory'] }
    const r = at?.frame ? await dialog.showOpenDialog(at.frame.win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : r.filePaths[0] ?? null
  })
  // A page asks whether its tab is on screen yet: at once if it is, else when
  // you come to it (see markSeen).
  ipcMain.handle('tab:when-shown', (e) => {
    if (!isAppUrl(e.senderFrame?.url || '')) throw new Error('not the app')
    const at = tabOfContents(e.sender)
    return at && at.tab.unseen ? new Promise((resolve) => at.tab.waiting.push(resolve)) : undefined
  })
  // Instant non-Spaces video fullscreen: bypasses Chromium's HTML5 fullscreen
  // API and macOS's animated window resize by expanding directly to the active
  // display's full bounds with `animate = false` (~2ms enter & exit).
  ipcMain.handle('video:fullscreen', (e, on) => {
    if (!isAppUrl(e.senderFrame?.url || '')) throw new Error('not the app')
    const at = tabOfContents(e.sender)
    if (!at) return false
    const { frame: f, tab } = at
    if (!f || tab !== f.active) return false
    if (on) {
      f.videoFull = tab
      if (!f.win.isFullScreen() && !f.enteredSimpleForVideo) {
        f.enteredSimpleForVideo = true
        f.preSimpleBounds = f.win.getBounds()
        const display = screen.getDisplayMatching(f.preSimpleBounds)
        f.win.setWindowButtonVisibility?.(false)
        f.win.setAlwaysOnTop(true, 'screen-saver')
        f.win.setBounds(display.bounds, false)
      }
      layout(f)
      return true
    }
    if (f.videoFull === tab) f.videoFull = null
    if (f.enteredSimpleForVideo) {
      f.enteredSimpleForVideo = false
      exitVideoSimpleFullScreen(f)
    } else {
      layout(f)
    }
    return false
  })
}

/** Only the packaged app updates itself, and only with the release key in it:
 *  a copy run from the repository is updated with git. */
function startUpdater() {
  const keyFile = path.join(__dirname, 'update-key.pem')
  if (!app.isPackaged || process.env.YTFEED_NO_UPDATES || !fs.existsSync(keyFile)) return
  let told = null
  updater = updates.createUpdater({
    currentVersion: app.getVersion(),
    exePath: app.getPath('exe'),
    home: HOME,
    publicKeyPem: fs.readFileSync(keyFile, 'utf8'),
    feedUrl: process.env.YTFEED_UPDATE_FEED || updates.FEED,
    onChange: (s) => {
      buildTrayMenu()
      for (const f of frameList()) for (const t of f.tabs) if (!t.view.webContents.isDestroyed()) t.view.webContents.send('updates:state', s)
      if (s.phase === 'ready' && told !== s.name && Notification.isSupported()) {
        told = s.name
        const n = new Notification({
          title: `YT Feed ${s.name} is ready`,
          body: 'It installs when you quit. Click to restart now.',
        })
        n.on('click', restartToUpdate)
        n.show()
      }
    },
  })
  buildTrayMenu()
  updater.schedule()
}

/** Permissions the page asks for: the app's own pages get what they ask (it is
 *  this app), anything else only fullscreen, which the YouTube player needs. */
function limitPermissions() {
  const allowed = (permission, url) => isAppUrl(url) || permission === 'fullscreen'
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(allowed(permission, details.requestingUrl || wc.getURL()))
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin) => allowed(permission, origin))
}

/** Make whoever opened the app its owner, on the first launch.
 *
 *  A fresh install is unclaimed, and the backend's way in is the setup token it
 *  writes into the data folder, meant for the person who started it. Here that
 *  person is whoever opened the app, and the backend listens on 127.0.0.1 only,
 *  so the app presents the token itself. From inside the window, so the session
 *  cookie the claim sets lands in the window's own browser. */
async function claimIfUnclaimed() {
  const status = await (await fetch(`${running.url}/api/setup/status`)).json()
  if (status.claimed) return
  const token = fs.readFileSync(path.join(running.dirs.data, 'setup-token'), 'utf8').trim()
  // Any same-origin page will do to send it from; this one renders nothing.
  const wc = firstFrame.tabs[0].view.webContents
  await wc.loadURL(`${running.url}/api/health`)
  const ok = await wc.executeJavaScript(`
    fetch('/api/setup/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(${JSON.stringify({ token })}),
    }).then((r) => r.ok)
  `)
  if (!ok) throw new Error("couldn't set up this copy (see the backend log)")
}

/** Load the extension's player half (see player.js) before the first page, so
 *  its content scripts are in place when the app decides how to build players. */
async function loadPlayerExtension(extensionDir) {
  const dir = player.buildPlayerExtension({
    sourceDir: extensionDir,
    outDir: path.join(services.layout(HOME).run, 'player-extension'),
  })
  await session.defaultSession.extensions.loadExtension(dir)
}

/** Loopback listener the backend forwards POST /api/desktop/open to, so the
 *  Chrome extension can open a video tab directly without per-site ytfeed://
 *  protocol prompts. Authenticated with a per-launch token passed only to our
 *  backend child process. */
function startOpenServer() {
  const token = crypto.randomBytes(16).toString('hex')
  const expected = Buffer.from(token)
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/open') {
        res.writeHead(404).end()
        return
      }
      const given = Buffer.from(String(req.headers['x-ytfeed-token'] || ''))
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
        res.writeHead(403).end()
        return
      }
      let raw = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        raw += chunk
        if (raw.length > 4096) req.destroy()
      })
      req.on('end', () => {
        let body = null
        try { body = JSON.parse(raw) } catch { /* bad json */ }
        const url = typeof body?.url === 'string' ? body.url : ''
        if (!links.pathFor(url)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"opened":false}')
          return
        }
        openLink(url)
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"opened":true}')
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, url: `http://127.0.0.1:${port}/open`, token })
    })
  })
}

async function start() {
  limitPermissions()
  appBridge()
  createTray()
  startUpdater()
  stripBridge()
  overviewBridge()
  ipcMain.on('nav:log', (_e, what) => navLog(String(what).slice(0, 40)))
  ipcMain.on('nav:back', (e) => {
    if (!isAppUrl(e.senderFrame?.url || '')) return
    const at = tabOfContents(e.sender)
    if (at) goBack(at.frame)
  })
  ipcMain.on('nav:forward', (e) => {
    if (!isAppUrl(e.senderFrame?.url || '')) return
    const at = tabOfContents(e.sender)
    if (at) goForward(at.frame)
  })
  if (process.env.YTFEED_HIDDEN) testHooks()
  const first = createFrame()
  addTab(first)
  await showStatus('Starting YT Feed…')
  try {
    const resources = app.isPackaged
      ? services.packagedResources(process.resourcesPath)
      : services.devResources(path.resolve(__dirname, '..'))
    // Without it the app still works, as it does in a browser with no extension.
    await loadPlayerExtension(resources.extensionDir).catch((e) => console.error('player extension:', e))
    if (!fs.existsSync(path.join(resources.spaDir, 'index.html'))) {
      throw new Error('The frontend isn\'t built yet: run `npm run build` in frontend/.')
    }
    const bridge = await startOpenServer()
    openServer = bridge.server
    startupAbort = new AbortController()
    running = await services.startAll({
      home: HOME, resources, execPath: process.execPath,
      openUrl: bridge.url, openToken: bridge.token, version: app.getVersion(),
      signal: startupAbort.signal,
      // The backend stopped by itself and is back (services.js, keepRunning).
      // The pages waited, saying so (ProblemNotice); only one that was being
      // loaded in between has nothing to show.
      onBackendUp: () => { for (const f of frameList()) for (const t of f.tabs) retryFailed(t) },
      onBackendGone: (service) => {
        if (quitting) return
        for (const f of frameList()) void showStatus('YT Feed keeps stopping.', `Quit it and open it again. If that doesn't help, see ${service.log}`, f)
        void offerGoingBack()
      },
    })
    startupAbort = null
    await claimIfUnclaimed()
    // A new version's first launch: forget the window's cached pages, or it
    // can go on running the old version's page (it did, before the backend
    // marked the page no-cache).
    if (updates.firstLaunchOf(HOME, app.getVersion())) await session.defaultSession.clearCache()
    // Last time's windows and tabs, or the feed.
    const saved = readSession()
    if (saved.length) restoreSession(saved)
    else await firstFrame.tabs[0].view.webContents.loadURL(running.url).then(() => forgetStart(firstFrame.tabs[0]))
    ready = true
    saveSoon()
    // A ytfeed:// link that started the app: its own tab, after them.
    const link = pendingPath
    pendingPath = null
    if (link && link !== '/') openTab(link)
  } catch (e) {
    startupAbort = null
    if (!quitting) await showStatus("YT Feed couldn't start.", String(e && e.message ? e.message : e))
    await offerGoingBack()
  }
}

if (!app.requestSingleInstanceLock()) {
  // Opened twice: the first copy brings its window forward (second-instance).
  app.quit()
} else {
  app.setName('YT Feed')
  // Before ready: a link that launches the app arrives this early.
  app.on('open-url', (e, url) => { e.preventDefault(); openLink(url) })
  // macOS sends a ytfeed:// link only to an app whose Info.plist declares the
  // scheme, which the packaged app's does; this makes it the handler.
  if (app.isPackaged) app.setAsDefaultProtocolClient(links.SCHEME)
  app.on('second-instance', showWindow)
  app.on('activate', showWindow)       // the Dock icon
  app.on('window-all-closed', () => { /* stay in the menu bar */ })
  app.on('before-quit', (e) => {
    if (!quitting) saveSession()
    quitting = true
    startupAbort?.abort()
    endDragPreview()
    openServer?.close()
    openServer = null
    const hasServices = Boolean(running) || services.hasActive()
    if (stopped || !hasServices) {
      // A staged update replaces the app once this process has gone.
      updater?.installOnQuit({ relaunch: relaunchAfterQuit })
      return
    }
    // Stop the services first: a backend killed mid-write is how SQLite files
    // get hurt, and orphans would hold the ports against the next launch.
    e.preventDefault()
    const stopAll = running ? running.stop() : services.stopAll()
    stopAll.finally(() => { stopped = true; app.quit() })
  })
  app.whenReady().then(start).catch((e) => {
    dialog.showErrorBox("YT Feed couldn't start", String(e))
    app.quit()
  })
}
