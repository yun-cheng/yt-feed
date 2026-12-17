// Launch the real app in a throwaway home, on ports of its own, and check what
// a first launch has to get right: the services start, the window lands on the
// app already set up, closing keeps it running, Quit stops everything, and a
// second launch finds the first one's data.
//
//   npm run smoke            (the frontend must be built: npm run build in frontend/)
//   npm run smoke:packaged   the built YT Feed.app instead (npm run dist first),
//                            plus a ytfeed:// link sent through macOS itself
//
// Nothing here touches a real install: the home is a temp folder, and the
// window stays hidden.

import { _electron as electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-smoke-'))
const port = 47850
const origin = `http://localhost:${port}`
const env = { ...process.env, YTFEED_HOME: home, YTFEED_PORT: String(port), YTFEED_HIDDEN: '1', YTFEED_SILENT: '1', SYNC_REQUIRED: '0', YTFEED_NO_UPDATES: '1' }
// "Me at the zoo": 19 seconds, embeddable, and not going anywhere.
const VIDEO = 'jNQXAC9IVRw'

const step = (s) => console.log(`- ${s}`)
const up = async (url) => { try { return (await fetch(url)).ok } catch { return false } }

const PACKAGED = process.argv.includes('--packaged')
const APP_BUNDLE = path.join(desktop, 'dist', 'mac-arm64', 'YT Feed.app')
const RESOURCES = path.join(APP_BUNDLE, 'Contents', 'Resources')

async function launch() {
  const app = await electron.launch(PACKAGED
    ? { executablePath: path.join(APP_BUNDLE, 'Contents', 'MacOS', 'YT Feed'), args: [], env }
    : { args: [desktop], env })
  const page = await app.firstWindow()
  await page.waitForURL((u) => u.href.startsWith(origin) && !u.pathname.startsWith('/api'), { timeout: 120000 })
  await page.getByText('My Feed').first().waitFor({ timeout: 30000 })
  return { app, page }
}

async function youtubeFrame(page, ms = 90000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const f = page.frames().find((f) => /youtube(-nocookie)?\.com\/embed\//.test(f.url()))
    if (f) return f
    await page.waitForTimeout(250)
  }
  throw new Error('no YouTube player on the watch page')
}

async function quit(app) {
  const closed = new Promise((r) => app.process().once('exit', r))
  await app.evaluate(({ app }) => app.quit())
  await closed
}

try {
  let { app, page } = await launch()
  step('first launch: the window opens on the feed')

  // First, before anything here runs script in the page: Playwright's evaluate
  // counts as a click, and the point is that nobody clicked. The player decides
  // muted or not as it's built, so what it decided can be read afterwards.
  await page.goto(`${origin}/watch/${VIDEO}`)
  const yt = await youtubeFrame(page)
  assert.match(await page.evaluate(() => document.querySelector('iframe[src*="/embed/"]').src), /[?&]controls=0/)
  await yt.waitForSelector('#player-controls', { state: 'attached', timeout: 60000 })
  await yt.waitForFunction(() => {
    const v = document.querySelector('video')
    return v && !v.paused && v.currentTime > 1
  }, null, { timeout: 60000 })
  const playing = await yt.evaluate(() => ({
    muted: document.querySelector('video').muted,
    overlays: getComputedStyle(document.querySelector('#player-controls')).display,
  }))
  assert.deepEqual(playing, { muted: false, overlays: 'none' })
  step("a watch page plays with sound, under the app's own bar, YouTube's overlays hidden")

  const boost = await page.evaluate(() => new Promise((resolve) => {
    addEventListener('message', (e) => {
      if (e.data?.__ytFeed === 'boost' && e.data.op === 'ready') resolve(true)
    })
    document.querySelector('iframe[src*="/embed/"]').contentWindow.postMessage({ __ytFeed: 'boost', op: 'ping' }, '*')
    setTimeout(() => resolve(false), 5000)
  }))
  assert.equal(boost, true, 'the boost script answers in the player')
  step('the volume boost is there')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ytfeedEmbedClean), '1')
  await page.goto(origin)
  await page.getByText('My Feed').first().waitFor()

  // A fresh install never connected YouTube; that's not a token gone bad.
  const token = await page.evaluate(() => fetch('/api/youtube-token').then((r) => r.json()))
  assert.deepEqual(token, { ok: null, reason: 'not connected' })
  assert.equal(await page.getByText('Re-authenticate').count(), 0, 'no token banner')

  const me = await page.evaluate(() => fetch('/api/auth/me').then((r) => r.json()))
  assert.ok(me && me.id, `signed in as the owner: ${JSON.stringify(me)}`)
  const status = await (await fetch(`${origin}/api/setup/status`)).json()
  assert.equal(status.claimed, true)
  step('it set itself up: owned, and the window is signed in')

  assert.ok(fs.existsSync(path.join(home, 'data', 'youtube_feed.db')), 'database in the home')
  assert.ok(fs.existsSync(path.join(home, 'logs', 'backend.log')), 'backend log')
  assert.ok(fs.existsSync(path.join(home, 'run', 'backend.pid')), 'pid file while running')
  // last-version: which version ran last, so a new one starts on a fresh cache.
  assert.deepEqual(fs.readdirSync(home).sort(), ['browser', 'data', 'last-version', 'logs', 'run'])
  step('the database, logs, pid files and browser profile are all in its own folder')

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  const windows = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), destroyed: w.isDestroyed() })))
  assert.deepEqual(windows, [{ visible: false, destroyed: false }])
  assert.ok(await up(`${origin}/api/health`), 'still serving with the window closed')
  step('closing the window keeps the app running')

  await quit(app)
  assert.equal(await up(`${origin}/api/health`), false, 'backend stopped')
  assert.equal(await up(`http://127.0.0.1:${port + 1}/health`), false, 'search stopped')
  assert.equal(fs.existsSync(path.join(home, 'run', 'backend.pid')), false, 'pid file cleared')
  step('Quit stops the backend and search')

  ;({ app, page } = await launch())
  const again = await page.evaluate(() => fetch('/api/auth/me').then((r) => r.json()))
  assert.equal(again.id, me.id, 'the same owner')
  step('a second launch opens straight onto the same install')

  // Settings asks the app for its version and updates (preload.js). Updates
  // are off for this run, so: the version, and no update button.
  const version = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8')).version.replace('-', '.')
  assert.deepEqual(await page.evaluate(() => window.ytfeedApp.info()), { version, updates: null })
  await page.goto(`${origin}/settings`)
  await page.getByText(`YT Feed ${version}`).waitFor({ timeout: 15000 })
  assert.equal(await page.getByText('Check for Updates').count(), 0)
  step('Settings shows the version, from the app itself')

  // How the browser extension tells the Mac app from the app in a tab.
  assert.equal((await (await fetch(`${origin}/api/health`)).json()).desktop, true)
  // macOS hands a ytfeed:// link to the app as `open-url` (once packaged, it
  // routes the scheme here); sent directly, it is the same event.
  const openUrl = (url) => app.evaluate(({ app }, url) => app.emit('open-url', { preventDefault() {} }, url), url)
  await openUrl(`ytfeed://watch/${VIDEO}?t=5`)
  await page.waitForURL((u) => u.pathname === `/watch/${VIDEO}`, { timeout: 30000 })
  await openUrl('ytfeed://watch/../../api/setup')
  await page.waitForTimeout(500)
  assert.equal(new URL(page.url()).pathname, `/watch/${VIDEO}`, 'a link that names no video goes nowhere')
  step('a ytfeed:// link opens its video; one that names none is ignored')

  // The mouse's back and forward buttons (preload.js); Playwright's mouse has
  // no such buttons, so the events the page would get.
  const mouse = (button) => page.evaluate((button) => {
    for (const type of ['mousedown', 'mouseup']) {
      document.body.dispatchEvent(new MouseEvent(type, { button, bubbles: true }))
    }
  }, button)
  await mouse(3)
  await page.waitForURL((u) => u.pathname === '/settings', { timeout: 15000 })
  await mouse(4)
  await page.waitForURL((u) => u.pathname === `/watch/${VIDEO}`, { timeout: 15000 })
  step("the mouse's back and forward buttons go back and forward")

  // yt-dlp's JavaScript runtime: the app's own binary, run as Node.
  assert.equal(execFileSync(path.join(home, 'run', 'node'), ['-p', '6 * 7'], { encoding: 'utf8' }).trim(), '42')
  step("yt-dlp gets the app's own Node for YouTube's challenge")

  if (PACKAGED) {
    // What it runs is its own: the bundled Python and Meilisearch.
    const commandOf = (name) => execFileSync('ps', ['-o', 'command=', '-p',
      fs.readFileSync(path.join(home, 'run', `${name}.pid`), 'utf8').trim()], { encoding: 'utf8' })
    assert.ok(commandOf('backend').startsWith(path.join(RESOURCES, 'python', 'bin', 'python3') + ' -I -B -u'))
    assert.ok(commandOf('meili').startsWith(path.join(RESOURCES, 'meilisearch')))
    step('it runs its own Python and Meilisearch')

    // The way Chrome hands one over: macOS finds the app that declares the
    // scheme, and this one is running, so the link comes to it.
    await page.goto(origin)
    execFileSync('open', [`ytfeed://watch/${VIDEO}?t=3`])
    await page.waitForURL((u) => u.pathname === `/watch/${VIDEO}`, { timeout: 30000 })
    step('macOS hands a ytfeed:// link to the running app')
  }
  await quit(app)
  console.log('ok')
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
