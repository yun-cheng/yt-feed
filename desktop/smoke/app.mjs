// Launch the real app in a throwaway home, on ports of its own, and check what
// a first launch has to get right: the services start, the window lands on the
// app already set up, closing keeps it running, Quit stops everything, and a
// second launch finds the first one's data.
//
//   npm run smoke            (the frontend must be built: npm run build in frontend/)
//
// Nothing here touches a real install: the home is a temp folder, and the
// window stays hidden.

import { _electron as electron } from 'playwright-core'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-smoke-'))
const port = 47850
const origin = `http://localhost:${port}`
const env = { ...process.env, YTFEED_HOME: home, YTFEED_PORT: String(port), YTFEED_HIDDEN: '1' }

const step = (s) => console.log(`- ${s}`)
const up = async (url) => { try { return (await fetch(url)).ok } catch { return false } }

async function launch() {
  const app = await electron.launch({ args: [desktop], env })
  const page = await app.firstWindow()
  await page.waitForURL((u) => u.href.startsWith(origin) && !u.pathname.startsWith('/api'), { timeout: 120000 })
  await page.getByText('My Feed').first().waitFor({ timeout: 30000 })
  return { app, page }
}

async function quit(app) {
  const closed = new Promise((r) => app.process().once('exit', r))
  await app.evaluate(({ app }) => app.quit())
  await closed
}

try {
  let { app, page } = await launch()
  step('first launch: the window opens on the feed')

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
  assert.deepEqual(fs.readdirSync(home).sort(), ['browser', 'data', 'logs', 'run'])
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
  await quit(app)
  console.log('ok')
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
