// YT Feed as a Mac app: one window over the app's own backend, run on this Mac.
//
// The window is a browser pointed at http://localhost:<port>, served by the
// backend this process starts (services.js). Not a file:// page: YouTube's
// player refuses to load in a page without a real web origin, and the backend
// already serves the built frontend for the Docker image.
//
// Closing the window keeps the app running in the menu bar, so the scans carry
// on and the window comes back instantly; Quit stops everything.

const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, nativeTheme, shell, session } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const services = require('./services')
const player = require('./player')
const links = require('./links')
const updates = require('./updates')

// Everything this app keeps, in one folder: ~/Library/Application Support/YT
// Feed, or another when asked (a test run, a second profile). Inside it, data/
// is the backend's (the database, downloads, keys), logs/ and run/ are the
// services', and browser/ is the window's own cookies and caches, set before
// anything reads it so they move with the rest.
const HOME = process.env.YTFEED_HOME
  ? path.resolve(process.env.YTFEED_HOME)
  : path.join(app.getPath('appData'), 'YT Feed')
app.setPath('userData', path.join(HOME, 'browser'))

let win = null
let tray = null
let running = null       // what services.startAll returned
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

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    title: 'YT Feed',
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#ffffff',
    webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      // The version and updates, for Settings (preload.js; answered by appBridge).
      preload: path.join(__dirname, 'preload.js'),
      // A video starts with sound, whether you clicked your way to it or
      // opened it from YouTube: in a browser, the latter starts muted.
      // Electron's default today, spelled out so a change of default can't
      // quietly bring the muted starts back (the smoke run would catch it).
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  // For test runs: everything plays as usual, and none of it is heard.
  if (process.env.YTFEED_SILENT) win.webContents.setAudioMuted(true)
  win.once('ready-to-show', () => { if (!process.env.YTFEED_HIDDEN) win.show() })

  // Closing hides: the app stays in the menu bar. Quit is what stops it.
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide() }
  })
  win.on('closed', () => { win = null })

  const wc = win.webContents
  // Links off the app open in the browser you use, not in here: YouTube itself,
  // a channel's site, Google's sign-in (which refuses embedded browsers anyway).
  wc.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) return { action: 'allow' }
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  const keepInside = (e, url) => {
    if (url.startsWith('file:') || isAppUrl(url)) return
    e.preventDefault()
    void shell.openExternal(url)
  }
  wc.on('will-navigate', keepInside)
  wc.on('will-redirect', keepInside)
  return win
}

function showWindow() {
  if (!win) {
    createWindow()
    if (running) void win.loadURL(running.url)
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/** Open a ytfeed:// link: the window comes forward, on the page it names. One
 *  that arrives while the app is still starting (it's what started it) waits for
 *  the first page and takes its place. */
function openLink(url) {
  const target = links.pathFor(url)
  if (target === null) return
  if (!ready) { pendingPath = target; return }
  showWindow()
  if (target !== '/' || !win.webContents.getURL().startsWith(running.url)) {
    void win.loadURL(running.url + target)
  }
  // From another app's click (the extension, in Chrome), so take the focus.
  app.focus({ steal: true })
}

function showStatus(message, detail = '') {
  if (!win) createWindow()
  return win.loadFile(path.join(__dirname, 'status.html'), { query: { message, detail } })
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
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]))
}

/** The menu-bar menu; its update item follows the updater's state. */
function buildTrayMenu() {
  buildAppMenu()
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open YT Feed', click: showWindow },
    { type: 'separator' },
    ...updateMenuItems(),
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
async function checkForUpdates() {
  const s = await updater.check()
  if (s.phase === 'ready') return // the notification and the menu say so
  if (s.phase === 'available') {
    const { response } = await dialog.showMessageBox({
      message: `YT Feed ${s.name} is out.`,
      detail: 'This copy can\'t update itself where it is. Download the new one and drag it to Applications.',
      buttons: ['Download', 'Later'],
    })
    if (response === 0) void shell.openExternal(updates.RELEASES)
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
  handle('app:info', () => ({ version: versionName(), updates: updater ? updater.state : null }))
  handle('updates:check', () => (updater ? updater.check() : null))
  handle('updates:restart', () => { if (updater?.state.phase === 'ready') restartToUpdate() })
  handle('updates:download-page', () => { void shell.openExternal(updates.RELEASES) })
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
      win?.webContents.send('updates:state', s)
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
  await win.loadURL(`${running.url}/api/health`)
  const ok = await win.webContents.executeJavaScript(`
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

async function start() {
  limitPermissions()
  appBridge()
  createTray()
  startUpdater()
  createWindow()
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
    running = await services.startAll({ home: HOME, resources, execPath: process.execPath })
    running.backend.child.on('exit', () => {
      if (!quitting) void showStatus('YT Feed stopped unexpectedly.', `See ${running.backend.log}`)
    })
    await claimIfUnclaimed()
    // A new version's first launch: forget the window's cached pages, or it
    // can go on running the old version's page (it did, before the backend
    // marked the page no-cache).
    if (updates.firstLaunchOf(HOME, app.getVersion())) await session.defaultSession.clearCache()
    const first = pendingPath || ''
    pendingPath = null
    await win.loadURL(running.url + (first === '/' ? '' : first))
    ready = true
  } catch (e) {
    await showStatus("YT Feed couldn't start.", String(e && e.message ? e.message : e))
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
    quitting = true
    if (stopped || !running) {
      // A staged update replaces the app once this process has gone.
      updater?.installOnQuit({ relaunch: relaunchAfterQuit })
      return
    }
    // Stop the services first: a backend killed mid-write is how SQLite files
    // get hurt, and orphans would hold the ports against the next launch.
    e.preventDefault()
    running.stop().finally(() => { stopped = true; app.quit() })
  })
  app.whenReady().then(start).catch((e) => {
    dialog.showErrorBox("YT Feed couldn't start", String(e))
    app.quit()
  })
}
