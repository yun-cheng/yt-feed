// Launch the real app in a throwaway home, on ports of its own, and check what
// a first launch has to get right: the services start, the window lands on the
// app already set up, closing keeps it running, Quit stops everything, and a
// second launch finds the first one's data.
//
//   npm run smoke            (the frontend must be built: npm run build in frontend/)
//   npm run smoke:packaged   the built YT Feed.app instead (npm run dist first),
//                            plus a ytfeed:// link sent through macOS itself
//   … -- --no-youtube        without playing a YouTube video, for GitHub's
//                            machines, which YouTube may ask to sign in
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const up = async (url) => { try { return (await fetch(url)).ok } catch { return false } }

const PACKAGED = process.argv.includes('--packaged')
const YOUTUBE = !process.argv.includes('--no-youtube')
const APP_BUNDLE = path.join(desktop, 'dist', 'mac-arm64', 'YT Feed.app')
const RESOURCES = path.join(APP_BUNDLE, 'Contents', 'Resources')

let live = null   // the app now running, for a failure to shut down

async function launch() {
  const app = live = await electron.launch(PACKAGED
    ? { executablePath: path.join(APP_BUNDLE, 'Contents', 'MacOS', 'YT Feed'), args: [], env }
    : { args: [desktop], env })
  // Found by its address: the tab strip is a page too, and on a slow machine
  // it can be the first one Playwright hears of.
  const onApp = (p) => {
    if (p.isClosed() || !p.url().startsWith(`${origin}/`)) return false
    return !new URL(p.url()).pathname.startsWith('/api')
  }
  const until = Date.now() + 120000
  let page
  while (!(page = app.windows().find(onApp))) {
    if (Date.now() > until) {
      throw new Error(`the window never reached the app; its pages: ${app.windows().map((p) => p.url()).join(' , ')}`)
    }
    await wait(100)
  }
  await page.getByText('My Feed').first().waitFor({ timeout: 30000 })
  return { app, page }
}

/** Shut down an app a failed check left running: its services would hold the
 *  ports against the next run. */
async function shutDown() {
  let child = null
  try { child = live?.process() } catch { /* Playwright let go of it: it has quit */ }
  if (!child || child.exitCode !== null) return
  await Promise.race([quit(live).catch(() => {}), wait(15000)])
  if (child.exitCode === null) child.kill('SIGKILL')
}

/** What the services said, before the home they wrote it in goes. */
function showLogs() {
  const dir = path.join(home, 'logs')
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.log')) : []) {
    console.error(`--- ${f}\n${fs.readFileSync(path.join(dir, f), 'utf8').split('\n').slice(-40).join('\n')}`)
  }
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
  assert.equal(await app.evaluate(({ webContents }) => webContents.getAllWebContents()
    .find((wc) => wc.getURL().startsWith('http://localhost:')).navigationHistory.canGoBack()), false,
  'nothing before the feed to go back to: not the starting screen')

  if (YOUTUBE) {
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

    const volume = await page.evaluate(() => new Promise((resolve) => {
      addEventListener('message', (e) => {
        if (e.data?.__ytFeed === 'boost' && e.data.op === 'ready') resolve(true)
      })
      document.querySelector('iframe[src*="/embed/"]').contentWindow.postMessage({ __ytFeed: 'boost', op: 'ping' }, '*')
      setTimeout(() => resolve(false), 5000)
    }))
    assert.equal(volume, true, 'the volume script answers in the player')
    step('balanced volume is there')
  }
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ytfeedEmbedClean), '1')
  await page.goto(origin)
  await page.getByText('My Feed').first().waitFor()

  // A fresh install never connected YouTube; that's not a token gone bad.
  assert.deepEqual(await page.evaluate(() => fetch('/api/problems').then((r) => r.json())), { problems: [], restored: null })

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

  // The backend dying is a pause, not the end: it's started again, and the page
  // carries on where it was.
  const pid = () => { try { return fs.readFileSync(path.join(home, 'run', 'backend.pid'), 'utf8').trim() } catch { return '' } }
  const backAfter = async (old) => {
    const until = Date.now() + 60000
    while (Date.now() < until) {
      if (pid() && pid() !== old && await up(`${origin}/api/health`)) return
      await wait(200)
    }
    throw new Error('the backend did not come back')
  }
  const died = pid()
  await page.evaluate(() => { window.stillHere = true })
  process.kill(Number(died), 'SIGKILL')
  await backAfter(died)
  assert.equal(await page.evaluate(() => window.stillHere), true, 'the page was left alone')
  step('a backend that dies is started again')

  // A backup and back, through the app's own page.
  const api = (p, body) => page.evaluate(async ([p, body]) => {
    const r = await fetch(p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`)
    return r.json()
  }, [p, body])
  const names = async () => (await api('/api/playlists')).map((l) => l.name)
  await api('/api/playlists', { name: 'Before' })
  await page.goto(`${origin}/settings/backups`)
  await page.getByRole('button', { name: 'Back up now' }).click()
  await page.getByText('You made it').waitFor()
  await api('/api/playlists', { name: 'After' })
  assert.deepEqual((await names()).sort(), ['After', 'Before'])
  const replaced = pid()
  await page.evaluate(() => { window.stillHere = true })
  await page.getByRole('button', { name: 'Restore…' }).click()
  await page.getByRole('button', { name: 'Restore this backup' }).click()
  await backAfter(replaced)
  await page.waitForFunction(() => !window.stillHere, null, { timeout: 30000 })
  await page.getByText('Before a restore').waitFor()
  assert.deepEqual(await names(), ['Before'])
  step('a restore puts the library back, and the page loads again on it')
  await page.goto(origin)
  await page.getByText('My Feed').first().waitFor()

  const tabs = () => app.evaluate(() => globalThis.ytfeedTabs.windows())
  await app.evaluate(() => globalThis.ytfeedTabs.closeWindow(0))
  const windows = await tabs()
  assert.deepEqual(windows.map((w) => [w.visible, w.parked, w.tabs.length]), [[false, true, 1]])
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
  assert.equal(await page.evaluate(() => history.length), 1, 'the starting screen is not in its history')

  // Settings asks the app for its version and updates (preload.js). Updates
  // are off for this run, so: the version, and no update button.
  const version = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8')).version.replace('-', '.')
  assert.deepEqual(await page.evaluate(() => window.ytfeedApp.info()), { version, updates: null, previous: null })
  await page.goto(`${origin}/settings`)
  await page.getByText(`YT Feed ${version}`).waitFor({ timeout: 15000 })
  assert.equal(await page.getByText('Check for Updates').count(), 0)
  step('Settings shows the version, from the app itself')

  // How the browser extension tells the Mac app from the app in a tab.
  assert.equal((await (await fetch(`${origin}/api/health`)).json()).desktop, true)
  // macOS hands a ytfeed:// link to the app as `open-url` (once packaged, it
  // routes the scheme here); sent directly, it is the same event.
  const openUrl = (url) => app.evaluate(({ app }, url) => app.emit('open-url', { preventDefault() {} }, url), url)
  const hook = (name, ...args) => app.evaluate(({}, [name, args]) => globalThis.ytfeedTabs[name](...args), [name, args])
  // A new window makes two pages, its tab and its strip, in no set order:
  // wait on the windows themselves.
  const untilTabs = async (ok) => {
    for (const until = Date.now() + 30000; Date.now() < until; await wait(200)) {
      const ws = await tabs()
      if (ok(ws)) return ws
    }
    throw new Error(`windows never got there: ${JSON.stringify(await tabs())}`)
  }
  const allTabs = async () => (await tabs()).flatMap((w) => w.tabs)
  // The page at an address, once it's there: pages are told of in no set
  // order (a new window's strip is one too), so found by where they are.
  const pageWith = async (ok) => {
    for (const until = Date.now() + 30000; Date.now() < until; await wait(200)) {
      const p = app.windows().find((p) => !p.isClosed() && (() => { try { return ok(new URL(p.url())) } catch { return false } })())
      if (p) return p
    }
    throw new Error(`no such page: ${app.windows().map((p) => p.url())}`)
  }
  // Closed for Playwright too: a slow machine still lists the closing page for
  // a while, and pageWith would hand it out as the next one like it.
  const closeTab = async (id, p) => {
    await hook('closeTab', id)
    for (const until = Date.now() + 15000; !p.isClosed(); await wait(50)) {
      if (Date.now() > until) throw new Error(`a closed tab is still there: ${p.url()}`)
    }
  }
  const before = (await allTabs()).length
  await openUrl(`ytfeed://watch/${VIDEO}?t=5`)
  await pageWith((u) => u.pathname === `/watch/${VIDEO}`)
  assert.equal(new URL(page.url()).pathname, '/settings', 'the tab you were in stays where it was')
  await openUrl('ytfeed://watch/../../api/setup')
  await page.waitForTimeout(500)
  let now = await tabs()
  assert.equal(now.length, 1, 'one window')
  assert.deepEqual(now[0].tabs.map((t) => t.path), ['/settings', `/watch/${VIDEO}`], 'the link’s tab, beside the one you were in')
  assert.equal(now[0].tabs.length, before + 1, 'a link that names no video opens nothing')
  assert.equal(now[0].active, 1, 'shown')
  step('a ytfeed:// link opens its video in a new tab beside yours; one that names none is ignored')
  await closeTab(now[0].tabs[1].id, await pageWith((u) => u.pathname === `/watch/${VIDEO}`))

  // Direct loopback handoff used by the Chrome extension when the Mac app is
  // running: opens the same watch tab without Chrome's per-site protocol prompt.
  const openRes = await fetch(`${origin}/api/desktop/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ video_id: VIDEO, t: 12 }),
  })
  assert.equal(openRes.status, 200)
  await pageWith((u) => u.pathname === `/watch/${VIDEO}`)
  now = await tabs()
  assert.deepEqual(now[0].tabs.map((t) => t.path), ['/settings', `/watch/${VIDEO}`])
  step('POST /api/desktop/open opens a video tab directly in the running Mac app')
  await closeTab(now[0].tabs[1].id, await pageWith((u) => u.pathname === `/watch/${VIDEO}`))

  // The mouse's back and forward buttons (preload.js); Playwright's mouse has
  // no such buttons, so the events the page would get.
  const mouse = (button) => page.evaluate((button) => {
    for (const type of ['mousedown', 'mouseup']) {
      document.body.dispatchEvent(new MouseEvent(type, { button, bubbles: true }))
    }
  }, button)
  await mouse(3)
  await page.waitForURL((u) => u.pathname === '/', { timeout: 15000 })
  await mouse(4)
  await page.waitForURL((u) => u.pathname === '/settings', { timeout: 15000 })
  step("the mouse's back and forward buttons go back and forward")

  // Back on a fresh tab opened directly to a non-home page (no prior history)
  // returns to the homepage in place rather than doing nothing.
  await openUrl(`ytfeed://watch/${VIDEO}`)
  const watchTab = await pageWith((u) => u.pathname === `/watch/${VIDEO}`)
  await watchTab.waitForLoadState('domcontentloaded')
  await watchTab.evaluate(() => {
    for (const type of ['mousedown', 'mouseup']) {
      document.body.dispatchEvent(new MouseEvent(type, { button: 3, bubbles: true }))
    }
  })
  await watchTab.waitForFunction(() => window.location.pathname === '/', null, { timeout: 15000 })
  now = await tabs()
  await closeTab(now[0].tabs[1].id, watchTab)
  step('Back with no prior history returns a non-home tab to the homepage')

  // Tabs and windows. The menu's items, clicked as the menu would.
  const menu = (id) => app.evaluate(({ Menu }, id) => Menu.getApplicationMenu().getMenuItemById(id).click(), id)
  await menu('new-tab')
  await untilTabs((ws) => ws[0].tabs.length === 2)
  const feedTab = await pageWith((u) => u.pathname === '/')
  now = await tabs()
  assert.deepEqual(now.map((w) => w.tabs.map((t) => t.path)), [['/settings', '/']])
  assert.equal(now[0].active, 1)
  await menu('new-window')
  await untilTabs((ws) => ws.at(-1).tabs[0]?.path === '/' && ws.at(-1).strip)
  now = await tabs()
  assert.deepEqual(now.map((w) => w.tabs.map((t) => t.path)), [['/settings', '/'], ['/']])
  assert.ok(now.every((w) => w.strip), 'each window has its tab strip')
  step('File → New Tab and New Window open the feed')

  // The strip's own page draws what main.js says, and nothing else crosses.
  const strip = app.windows().find((p) => p.url().endsWith('/tabstrip.html'))
  assert.ok(strip, 'a tab strip page')
  assert.deepEqual(Object.keys(await strip.evaluate(() => window.tabStrip)).sort(),
    ['back', 'close', 'dragEnd', 'dragMove', 'drop', 'forward', 'home', 'menu', 'move', 'mute', 'newTab', 'onIncoming', 'onState', 'overview', 'reload', 'select'])
  assert.equal(await strip.evaluate(() => typeof window.ytfeedApp), 'undefined')
  await untilTabs(() => true)
  for (let i = 0; i < 50 && !(await hook('stripState', 0)).tabs[0].icon; i++) await wait(200)
  assert.match((await hook('stripState', 0)).tabs[0].icon, /\/favicon\.svg$/, "an app page's tab has the app's icon")
  step('each window has a tab strip, with only the strip’s own bridge')

  // Tab strip navigation buttons: Back, Forward, Reload, and Home.
  await hook('focus', 0)
  assert.equal(await strip.locator('#back').isDisabled(), true, 'Back is disabled on a fresh homepage tab')
  assert.equal(await strip.locator('#forward').isDisabled(), true, 'Forward is disabled with no forward history')
  await feedTab.goto(`${origin}/history`, { waitUntil: 'domcontentloaded' })
  await strip.waitForFunction(() => !document.getElementById('back')?.disabled)
  await strip.locator('#home').click()
  await feedTab.waitForFunction(() => window.location.pathname === '/')
  await strip.waitForFunction(() => !document.getElementById('back')?.disabled && document.getElementById('forward')?.disabled)
  await strip.locator('#back').click()
  await feedTab.waitForFunction(() => window.location.pathname === '/history')
  await strip.waitForFunction(() => !document.getElementById('forward')?.disabled)
  await strip.locator('#forward').click()
  await feedTab.waitForFunction(() => window.location.pathname === '/')
  await feedTab.evaluate(() => { window.__smokeReloadMarker = true })
  await strip.locator('#reload').click()
  await feedTab.waitForFunction(() => !window.__smokeReloadMarker && window.location.pathname === '/')
  step('tab strip Back, Forward, Reload, and Home buttons navigate the active tab')

  // ⌘-click on a card, or window.open: a tab of the app's, behind or not.
  await hook('focus', 0)
  await page.evaluate(() => window.open('/history'))
  const clicked = await pageWith((u) => u.pathname === '/history')
  assert.equal(await clicked.evaluate(() => typeof window.ytfeedApp), 'object', "it's one of the app's, preload and all")
  now = await tabs()
  assert.deepEqual(now[0].tabs.map((t) => t.url.replace(origin, '')), ['/settings', '/history', '/'])
  step("a link opened anew gets a tab of the app's own, beside the page it came from")

  // A card's link is YouTube's own; a middle click on it opens the app's
  // page for the video, in a tab behind, not YouTube in the browser.
  await page.evaluate((id) => {
    const a = document.createElement('a')
    a.href = `https://www.youtube.com/watch?v=${id}&t=7s`
    a.textContent = 'a card'
    a.id = 'yt-card'
    Object.assign(a.style, { position: 'fixed', left: '300px', top: '300px', padding: '20px', zIndex: 99999, background: '#fff' })
    document.body.append(a)
  }, VIDEO)
  for (const how of [{ button: 'middle' }, { modifiers: ['Meta'] }]) {
    const tabsBefore = (await tabs())[0].tabs.length
    const shownBefore = (await tabs())[0].tabs[(await tabs())[0].active].id
    await page.locator('#yt-card').click(how)
    now = await untilTabs((ws) => ws[0].tabs.length === tabsBefore + 1)
    const fromCard = now[0].tabs.find((t) => t.path === `/watch/${VIDEO}`)
    assert.ok(fromCard, `the video's own page in a tab: ${JSON.stringify(now[0].tabs.map((t) => t.url))}`)
    assert.ok(fromCard.url.endsWith('?t=7'), 'from where the link said')
    assert.equal(fromCard.unseen, true, 'behind the tab you were in, its video waiting')
    assert.equal(now[0].tabs[now[0].active].id, shownBefore, 'the tab shown stays shown')
    await hook('closeTab', fromCard.id)
    now = await untilTabs((ws) => ws[0].tabs.length === tabsBefore)
  }
  await page.evaluate(() => document.getElementById('yt-card').remove())
  step("a middle click or ⌘-click on a YouTube link opens the app's page for it in a tab behind")

  // As in Chrome: links opened from one page line up after it in the order
  // opened, and closing one goes to its next sibling, then back to the page.
  {
    const w0 = async () => (await tabs())[0]
    const start = await w0()
    const opener = start.tabs[start.active]
    const openerPage = await pageWith((u) => u.href === opener.url)
    const before = start.tabs.length
    // Two links opened behind (middle clicks), as from a list of cards.
    await openerPage.evaluate(() => {
      for (const [i, href] of ['/channels', '/playlists'].entries()) {
        const a = Object.assign(document.createElement('a'), { href, id: `opener-link-${i}`, textContent: href })
        Object.assign(a.style, { position: 'fixed', left: '300px', top: `${300 + i * 80}px`, padding: '20px', zIndex: 99999, background: '#fff' })
        document.body.append(a)
      }
    })
    await openerPage.locator('#opener-link-0').click({ button: 'middle' })
    await untilTabs((w) => w[0].tabs.length === before + 1)
    await openerPage.locator('#opener-link-1').click({ button: 'middle' })
    const ws = await untilTabs((w) => w[0].tabs.length === before + 2)
    await openerPage.evaluate(() => document.querySelectorAll('[id^=opener-link]').forEach((a) => a.remove()))
    const at = ws[0].tabs.findIndex((t) => t.id === opener.id)
    assert.deepEqual(ws[0].tabs.slice(at, at + 3).map((t) => t.path), [opener.path, '/channels', '/playlists'], 'after the page, in order')
    const [first, second] = ws[0].tabs.slice(at + 1, at + 3)
    await hook('select', first.id)
    await hook('closeTab', first.id)
    assert.equal((await w0()).tabs[(await w0()).active].id, second.id, 'closing one shows its sibling')
    await hook('closeTab', second.id)
    assert.equal((await w0()).tabs[(await w0()).active].id, opener.id, 'closing the last goes back to the page')
    // Gone to an unrelated tab and back, a close shows the tab beside it.
    await openerPage.evaluate(() => window.open('/channels'))
    const w2 = await untilTabs((w) => w[0].tabs.length === before + 1)
    const child = w2[0].tabs[w2[0].tabs.findIndex((t) => t.id === opener.id) + 1]
    const other = w2[0].tabs.find((t) => t.id !== opener.id && t.id !== child.id)
    await hook('select', other.id)
    await hook('select', child.id)
    assert.deepEqual((await hook('openers', 0)).filter((t) => t.opener !== null), [], 'openers forgotten')
    await hook('closeTab', child.id)
    await hook('select', opener.id)
    now = await tabs()
  }
  step('a link’s tab lines up after its page, and closing it goes back there, as in Chrome')

  // ⌘1–9 pick a tab, ⌘9 the last; ⇧⌘] and ⇧⌘[ go round.
  await menu('tab-1'); assert.equal((await tabs())[0].active, 0)
  await menu('tab-9'); assert.equal((await tabs())[0].active, 2)
  await menu('next-tab'); assert.equal((await tabs())[0].active, 0)
  await menu('prev-tab'); assert.equal((await tabs())[0].active, 2)
  await menu('tab-2'); assert.equal((await tabs())[0].active, 1)
  step('⌘1–9 and ⇧⌘[ ⇧⌘] pick tabs')

  // Every tab at a glance: ⇧⌘\ (or the strip's grid button) shows the
  // overview over the window, each window's tabs as cards; a click on one
  // goes to that tab, in whichever window, and the overview goes away.
  {
    await hook('focus', 0)
    await menu('show-all-tabs')
    const shown = await (async () => {
      for (let i = 0; i < 50; i++) { const o = await hook('overview', 0); if (o.shown) return o; await wait(100) }
    })()
    assert.ok(shown, 'the overview is shown')
    assert.deepEqual(shown.list.windows.map((w) => [w.current, w.tabs.length]), (await tabs()).map((w, i) => [i === 0, w.tabs.length]))
    const overview = await pageWith((u) => u.pathname === '/tab-overview')
    await overview.getByTestId('tab-card').first().waitFor({ timeout: 30000 })
    const cards = await overview.getByTestId('tab-card').count()
    assert.equal(cards, (await tabs()).reduce((n, w) => n + w.tabs.length, 0), 'a card for every tab, every window')
    assert.equal(await overview.evaluate(() => typeof window.ytfeedApp.tabOverview.list), 'function')
    // The card of the other window's tab: a click goes there.
    const target = (await tabs())[1].tabs[0]
    await overview.locator(`[data-tab-id="${target.id}"] h3`).click()
    await untilTabs((ws) => ws[1].tabs[ws[1].active].id === target.id)
    assert.equal((await hook('overview', 0)).shown, false, 'the overview goes away')
    // Only the overview may ask for the tabs.
    const refused = await page.evaluate(() => window.ytfeedApp.tabOverview.list().then(() => 'answered', (e) => 'refused'))
    assert.equal(refused, 'refused', 'a tab’s own page gets no answer')
    // Managing them: a tab closed, or dragged to the other window, and the
    // overview stays, up to date.
    await menu('show-all-tabs')
    for (let i = 0; i < 50 && !(await hook('overview', 0)).shown; i++) await wait(100)
    const extra = await (async () => {
      await page.evaluate(() => window.open('/channels'))
      return (await untilTabs((ws) => ws[0].tabs.some((t) => t.path === '/channels')))[0].tabs.find((t) => t.path === '/channels')
    })()
    // (A tab opened from a page shows it, and the overview makes way: back.)
    await menu('show-all-tabs')
    for (let i = 0; i < 50 && !(await hook('overview', 0)).shown; i++) await wait(100)
    await overview.locator(`[data-tab-id="${extra.id}"]`).waitFor({ timeout: 15000 })
    await overview.locator(`[data-tab-id="${extra.id}"]`).hover()
    await overview.locator(`[data-tab-id="${extra.id}"] button[aria-label="Close tab"]`).click()
    await untilTabs((ws) => !ws.flatMap((w) => w.tabs).some((t) => t.id === extra.id))
    assert.equal((await hook('overview', 0)).shown, true, 'closing a tab from the overview stays in it')
    await overview.locator(`[data-tab-id="${extra.id}"]`).waitFor({ state: 'detached', timeout: 15000 })
    // Drag this window's first card into the other window's section.
    const before0 = (await tabs())[0].tabs
    const before1 = (await tabs())[1].tabs
    const moving = before0[0]
    const fromBox = await overview.locator(`[data-tab-id="${moving.id}"]`).boundingBox()
    const toBox = await overview.locator(`[data-tab-id="${before1[0].id}"]`).boundingBox()
    await overview.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + 40)
    await overview.mouse.down()
    for (const f of [0.1, 0.4, 0.8, 1]) {
      await overview.mouse.move(
        fromBox.x + fromBox.width / 2 + (toBox.x + toBox.width * 0.75 - fromBox.x - fromBox.width / 2) * f,
        fromBox.y + 40 + (toBox.y + 40 - fromBox.y - 40) * f)
    }
    await overview.mouse.up()
    const after = await untilTabs((ws) => ws[1].tabs.some((t) => t.id === moving.id))
    assert.deepEqual(after[1].tabs.map((t) => t.id), [before1[0].id, moving.id, ...before1.slice(1).map((t) => t.id)], 'after the card it was dropped on')
    assert.notEqual(after[1].tabs[after[1].active].id, moving.id, 'in quietly, behind the tab shown there')
    assert.equal((await hook('overview', 0)).shown, true, 'still in the overview')
    // And back, by the bridge, before the first tab.
    await overview.evaluate(([id, win]) => window.ytfeedApp.tabOverview.move(id, win, 0), [moving.id, await hook('winId', 0)])
    await untilTabs((ws) => ws[0].tabs[0].id === moving.id)
    // Each card's key: 1, 2… for this window's tabs, q, w… for the next's.
    await overview.getByTestId('tab-key').first().waitFor({ timeout: 15000 })
    for (let i = 0; i < 50; i++) {
      if ((await overview.getByTestId('tab-key').count()) === (await tabs()).reduce((n, w) => n + w.tabs.length, 0)) break
      await wait(100)
    }
    assert.deepEqual(await overview.getByTestId('tab-key').allTextContents(),
      (await tabs()).flatMap((w, n) => w.tabs.map((_, i) => ['1234567890', 'qwertyuiop'][n][i])))
    const firstOf1 = (await tabs())[1].tabs[0]
    await overview.keyboard.press('q')
    await untilTabs((ws) => ws[1].tabs[ws[1].active].id === firstOf1.id)
    assert.equal((await hook('overview', 0)).shown, false, 'a card’s key goes to its tab')
    // Esc goes back too.
    await menu('show-all-tabs')
    for (let i = 0; i < 50 && !(await hook('overview', 0)).shown; i++) await wait(100)
    await overview.keyboard.press('Escape')
    for (let i = 0; i < 50 && (await hook('overview', 0)).shown; i++) await wait(100)
    assert.equal((await hook('overview', 0)).shown, false, 'Esc hides it')
    now = await tabs()
  }
  step('⇧⌘\\ shows every window’s tabs as cards: a click or its key goes to one, a close or a drag stays, Esc goes back')

  // Holding ⌘ on its own opens the overview, and again closes it; ⌘ held
  // for a shortcut, or a quick press, doesn't. Keys sent by Playwright skip
  // the hook a real keyboard goes through, so the keys as that hook has them.
  {
    const shownNow = async () => (await hook('overview', 0)).shown
    const key = (type, k, where = 'tab') => app.evaluate(({ webContents }, [type, k, where, origin]) => {
      const wc = webContents.getAllWebContents().find((w) => where === 'overview'
        ? w.getURL().endsWith('/tab-overview')
        : w.getURL().startsWith(origin) && !w.getURL().endsWith('/tab-overview'))
      wc.emit('before-input-event', { preventDefault() {} }, { type, key: k, isAutoRepeat: false, shift: false, alt: false, control: false, meta: true })
    }, [type, k, where, origin])
    await key('keyDown', 'Meta'); await wait(1000); await key('keyUp', 'Meta')
    assert.equal(await shownNow(), true, 'held ⌘ opens the overview')
    await key('keyDown', 'Meta', 'overview'); await wait(1000); await key('keyUp', 'Meta', 'overview')
    assert.equal(await shownNow(), false, 'held again, it closes')
    await key('keyDown', 'Meta'); await wait(150); await key('keyDown', 'k'); await wait(900); await key('keyUp', 'Meta')
    assert.equal(await shownNow(), false, 'not when ⌘ is held for a shortcut')
    await key('keyDown', 'Meta'); await wait(100); await key('keyUp', 'Meta'); await wait(800)
    assert.equal(await shownNow(), false, 'not on a quick press')
  }
  step('holding ⌘ on its own opens and closes the overview; a shortcut or a quick press doesn’t')

  // A tab dragged to the other window takes its page with it, as it was.
  const movedId = now[0].tabs[1].id
  await clicked.evaluate(() => { window.__kept = 'still here' })
  await hook('move', movedId, 1, 0)
  now = await tabs()
  assert.deepEqual(now.map((w) => w.tabs.map((t) => t.path)), [['/settings', '/'], ['/history', '/']])
  assert.equal(now[1].tabs[0].id, movedId)
  assert.equal(now[1].active, 0, 'shown where it landed')
  assert.equal(await clicked.evaluate(() => window.__kept), 'still here', 'the same page, not a reload')
  // ...and dragged off on its own, a window of its own.
  await hook('toNewWindow', movedId)
  now = await tabs()
  assert.deepEqual(now.map((w) => w.tabs.length), [2, 1, 1])
  assert.equal(await clicked.evaluate(() => window.__kept), 'still here')
  // Dragged back: the window it leaves, empty, closes.
  await hook('move', movedId, 0, 1)
  now = await tabs()
  assert.deepEqual(now.map((w) => w.tabs.map((t) => t.path)), [['/settings', '/history', '/'], ['/']])
  // Reordered in its strip.
  await hook('move', movedId, 0, 3)
  assert.deepEqual((await tabs())[0].tabs.map((t) => t.id).at(-1), movedId)
  const st = await hook('stripState', 0)
  assert.equal(st.tabs.length, 3)
  assert.equal(st.active, movedId)
  step('a tab moves between windows and out into its own, page and all, and back')

  // The same by the pointer, on the strip itself: dragged along it, a tab
  // moves; dragged off it, it leaves for a window of its own.
  // Which strip is window 0's: the one drawing its tabs.
  const firstIds = (await tabs())[0].tabs.map((t) => t.id)
  let strip0 = null
  for (const p of app.windows().filter((p) => !p.isClosed() && p.url().endsWith('/tabstrip.html'))) {
    const ids = await p.evaluate(() => [...document.querySelectorAll('.tab')].map((el) => Number(el.dataset.id)))
    if (JSON.stringify(ids) === JSON.stringify(firstIds)) strip0 = p
  }
  assert.ok(strip0, "window 0's strip draws its tabs")
  const tabBoxes = () => strip0.evaluate(() => [...document.querySelectorAll('.tab')].map((el) => {
    const r = el.getBoundingClientRect()
    return { id: Number(el.dataset.id), x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }
  }))
  const boxes = await tabBoxes()
  assert.ok(boxes.every((b) => b.w >= 150), `tabs get their width: ${boxes.map((b) => b.w)}`)
  const [first, , last] = boxes
  await strip0.mouse.move(first.x, first.y)
  await strip0.mouse.down()
  for (const dx of [10, 60, 200, last.x - first.x + 40]) await strip0.mouse.move(first.x + dx, first.y)
  await strip0.mouse.up()
  await untilTabs((ws) => ws[0].tabs.at(-1).id === first.id)
  step('a tab dragged along the strip moves there')
  await wait(300)
  const byPointer = (await tabBoxes())[1]
  await strip0.mouse.move(byPointer.x, byPointer.y)
  await strip0.mouse.down()
  for (const dy of [10, 40, 120, 300]) await strip0.mouse.move(byPointer.x + dy / 3, byPointer.y + dy)
  await strip0.mouse.up()
  now = await untilTabs((ws) => ws.length === 3)
  assert.deepEqual(now.map((w) => w.tabs.length), [2, 1, 1])
  assert.equal(now[2].tabs[0].id, byPointer.id, 'the tab dragged off is the new window’s')
  const remainingDomIds = await strip0.evaluate(() => [...document.querySelectorAll('.tab')].map((el) => Number(el.dataset.id)))
  assert.ok(!remainingDomIds.includes(byPointer.id), 'the original strip removes the detached tab from its DOM')
  await hook('move', byPointer.id, 0, 1)
  await untilTabs((ws) => ws.length === 2)
  step('a tab dragged off the strip becomes a window of its own')

  // As ⌘W does: closed, the tab beside it is shown, and it can be reopened.
  await hook('closeTab', movedId)
  now = await tabs()
  assert.equal(now[0].tabs.length, 2)
  assert.equal(now[0].active, 1)
  await menu('reopen-tab')
  await pageWith((u) => u.pathname === '/history')
  step('a closed tab can be reopened')

  // Closing every window: the last is put away, not closed, and the next tab
  // is it again.
  while ((await tabs()).filter((w) => !w.parked).length) {
    await hook('closeWindow', (await tabs()).findIndex((w) => !w.parked))
    await wait(200)
  }
  const left = await tabs()
  assert.equal(left.length, 1, 'one window put away')
  assert.ok(await up(`${origin}/api/health`), 'still serving')
  const keptTabs = left[0].tabs.map((t) => t.id)
  await menu('new-tab')
  await wait(1000)
  const back = await tabs()
  assert.equal(back.length, 1)
  assert.equal(back[0].parked, false, 'the window put away comes back')
  assert.deepEqual(back[0].tabs.map((t) => t.id).slice(0, keptTabs.length), keptTabs, 'with its tabs as they were')
  assert.equal(back[0].tabs.at(-1).path, '/', 'and the new tab')
  step('closing the last window puts it away, and a new tab brings it back as it was')

  // Next launch: the same windows and tabs, the one shown loaded, the rest
  // when you come to them.
  await menu('new-window')
  await untilTabs((ws) => ws.at(-1).tabs[0]?.path === '/' && ws.at(-1).strip)
  const savedWindows = (await tabs()).map((w) => ({ paths: w.tabs.map((t) => t.path), active: w.active }))
  await quit(app)
  ;({ app, page } = await launch())
  const restored = (await tabs()).map((w) => ({ paths: w.tabs.map((t) => t.path), active: w.active }))
  assert.deepEqual(restored, savedWindows, 'the same windows and tabs')
  const lazy = (await tabs()).flatMap((w) => w.tabs.filter((t, i) => i !== w.active).map((t) => t.lazy))
  assert.ok(lazy.length && lazy.every(Boolean), 'tabs not shown wait to load')
  step('the next launch brings back the windows and tabs')
  page = app.windows().find((p) => !p.isClosed() && p.url().startsWith(origin))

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
    execFileSync('open', [`ytfeed://watch/${VIDEO}?t=3`])
    await pageWith((u) => u.pathname === `/watch/${VIDEO}`)
    step('macOS hands a ytfeed:// link to the running app')
  }
  await quit(app)
  console.log('ok')
} catch (e) {
  showLogs()
  await shutDown().catch(() => {})
  throw e
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
