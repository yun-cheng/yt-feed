// The services behind the window: where they write, how they're started and
// stopped, and what a run that died leaves for the next one.

const { after, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const s = require('../services')

const made = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-desktop-')); made.push(d); return d }
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }) })

test('everything the app writes is under its one folder', () => {
  assert.deepEqual(s.layout('/h'), { home: '/h', data: '/h/data', logs: '/h/logs', run: '/h/run' })
})

test('fixed ports, so the extension can find the app; overridable for a second copy', () => {
  assert.deepEqual(s.ports({}), { app: 47800, meili: 47801 })
  assert.deepEqual(s.ports({ YTFEED_PORT: '47900' }), { app: 47900, meili: 47901 })
})

test("the backend writes into the app's data folder and adopts nothing from the repository", () => {
  const env = s.backendEnv({
    base: { PATH: '/usr/bin:/bin', OPENROUTER_API_KEY: 'x' },
    dataDir: '/h/data', spaDir: '/r/frontend/dist', port: 47800, meiliUrl: 'http://127.0.0.1:47801',
  })
  assert.equal(env.DATA_DIR, '/h/data')
  assert.equal(env.SPA_DIR, '/r/frontend/dist')
  assert.equal(env.APP_ORIGIN, 'http://localhost:47800')
  assert.equal(env.MEILI_URL, 'http://127.0.0.1:47801')
  assert.equal(env.SKIP_CONFIG_ADOPTION, '1')
  assert.equal(env.YTFEED_DESKTOP, '1')  // how the extension knows it's the Mac app
  // Started from the Finder, PATH has no Homebrew, where ffmpeg lives.
  assert.deepEqual(env.PATH.split(':'), ['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'])
})

test('the backend listens on this Mac only, with one worker', () => {
  const args = s.backendArgs({ backendDir: '/r/backend', port: 47800 })
  assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1')
  assert.equal(args[args.indexOf('--workers') + 1], '1')
  assert.equal(args[args.indexOf('--app-dir') + 1], '/r/backend')
  assert.equal(s.meiliArgs({ dataDir: '/h/data', port: 47801 })
    [s.meiliArgs({ dataDir: '/h/data', port: 47801 }).indexOf('--http-addr') + 1], '127.0.0.1:47801')
})

test("the packaged app runs its own copies, and its Python ignores this Mac's", () => {
  const r = s.packagedResources('/A/YT Feed.app/Contents/Resources')
  assert.equal(r.python, '/A/YT Feed.app/Contents/Resources/python/bin/python3')
  assert.equal(r.spaDir, '/A/YT Feed.app/Contents/Resources/frontend')
  assert.equal(r.meili, '/A/YT Feed.app/Contents/Resources/meilisearch')
  assert.equal(r.extensionDir, '/A/YT Feed.app/Contents/Resources/extension')
  const args = s.backendArgs({ backendDir: r.backendDir, port: 47800, packaged: r.packaged })
  assert.deepEqual(args.slice(0, 4), ['-I', '-B', '-u', '-m'])
  // In development it's the repository's virtualenv, as it is.
  assert.equal(s.backendArgs({ backendDir: '/r/backend', port: 47800 })[0], '-m')
})

test("yt-dlp's node is the app itself, run as Node", () => {
  // This Node stands in for the app's binary, at a path with a space and a
  // quote in it, as "YT Feed.app" and a home folder can have.
  const dir = path.join(tmp(), "it's here")
  fs.mkdirSync(dir)
  fs.symlinkSync(process.execPath, path.join(dir, 'YT Feed'))
  const shim = s.writeNodeShim(path.join(dir, 'run'), path.join(dir, 'YT Feed'))
  const out = execFileSync(shim, ['-e', 'console.log(process.env.ELECTRON_RUN_AS_NODE, 6 * 7)'], { encoding: 'utf8' })
  assert.equal(out.trim(), '1 42')
  assert.equal(s.backendEnv({ base: {}, dataDir: '/d', spaDir: '/s', port: 1, meiliUrl: 'm', nodePath: shim }).YTDLP_NODE_PATH, shim)
  assert.equal(s.backendEnv({ base: {}, dataDir: '/d', spaDir: '/s', port: 1, meiliUrl: 'm' }).YTDLP_NODE_PATH, undefined)
})

test('the desktop open bridge url and token pass through to the backend when provided', () => {
  const env = s.backendEnv({
    base: {}, dataDir: '/d', spaDir: '/s', port: 47800, meiliUrl: 'm',
    openUrl: 'http://127.0.0.1:50123/open', openToken: 'secret',
  })
  assert.equal(env.YTFEED_DESKTOP_OPEN_URL, 'http://127.0.0.1:50123/open')
  assert.equal(env.YTFEED_DESKTOP_OPEN_TOKEN, 'secret')
  const plain = s.backendEnv({ base: {}, dataDir: '/d', spaDir: '/s', port: 47800, meiliUrl: 'm' })
  assert.equal(plain.YTFEED_DESKTOP_OPEN_URL, undefined)
  assert.equal(plain.YTFEED_DESKTOP_OPEN_TOKEN, undefined)
})

test('a process a dead run left behind is stopped, a recycled pid is not', () => {
  const run = tmp()
  const killed = []
  const alive = new Set([111])
  const kill = (pid, sig) => {
    if (sig === 0) {
      if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      return
    }
    killed.push([pid, sig])
    if (sig === 'SIGTERM' || sig === 'SIGKILL') alive.delete(pid)
  }
  fs.writeFileSync(path.join(run, 'backend.pid'), '111')
  assert.equal(s.reapStale(run, 'backend', 'uvicorn', { ps: () => 'python -m uvicorn app.main:app', kill, waitMs: 100, pollMs: 5 }), true)
  fs.writeFileSync(path.join(run, 'backend.pid'), '222')
  assert.equal(s.reapStale(run, 'backend', 'uvicorn', { ps: () => '/Applications/Safari.app', kill, waitMs: 100, pollMs: 5 }), false)
  assert.deepEqual(killed, [[111, 'SIGTERM']])
  assert.equal(fs.existsSync(path.join(run, 'backend.pid')), false)
})

test('reapStale escalates to SIGKILL when a stale process ignores SIGTERM', () => {
  const run = tmp()
  const killed = []
  const kill = (pid, sig) => {
    if (sig === 0) return // stays alive until SIGKILL
    killed.push([pid, sig])
  }
  fs.writeFileSync(path.join(run, 'meili.pid'), '333')
  assert.equal(s.reapStale(run, 'meili', 'meilisearch', {
    ps: () => 'meilisearch --db-path /tmp/meili',
    kill,
    waitMs: 30,
    pollMs: 10,
  }), true)
  assert.deepEqual(killed, [[333, 'SIGTERM'], [333, 'SIGKILL']])
})

test('stopping a service terminates grandchildren in its process group and clears active tracking', async () => {
  const home = tmp()
  const dirs = s.layout(home)
  const childPidFile = path.join(home, 'grandchild.pid')
  const svc = s.startService({
    name: 'group-demo',
    command: process.execPath,
    args: [
      '-e',
      `const { spawn } = require('node:child_process');
       const fs = require('node:fs');
       const gc = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
       fs.writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
       setInterval(() => {}, 1000);`,
    ],
    cwd: home,
    env: process.env,
    dirs,
    marker: 'node',
  })
  assert.equal(s.hasActive(), true)
  // Wait for grandchild pid file to appear.
  const until = Date.now() + 3000
  while (!fs.existsSync(childPidFile) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 30))
  }
  const gcPid = Number(fs.readFileSync(childPidFile, 'utf8').trim())
  assert.ok(gcPid > 0)
  // Grandchild is alive before stopAll.
  assert.doesNotThrow(() => process.kill(gcPid, 0))
  await s.stopAll()
  assert.ok(svc.exited)
  assert.equal(s.hasActive(), false)
  // Grandchild should be terminated as well.
  const deadUntil = Date.now() + 2000
  let gcAlive = true
  while (Date.now() < deadUntil) {
    try { process.kill(gcPid, 0); await new Promise((r) => setTimeout(r, 30)) }
    catch { gcAlive = false; break }
  }
  assert.equal(gcAlive, false, 'grandchild process should not be orphaned')
})

test('waitUntilUp aborts immediately when startup signal is canceled', async () => {
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 20)
  await assert.rejects(
    s.waitUntilUp('http://127.0.0.1:9/', { ms: 5000, every: 50, signal: ac.signal, fetchImpl: () => { throw new Error('down') } }),
    /startup canceled/,
  )
})

test('a service logs to its file, keeps the last run, and stops on request', async () => {
  const home = tmp()
  const dirs = s.layout(home)
  fs.mkdirSync(dirs.logs, { recursive: true })
  fs.writeFileSync(path.join(dirs.logs, 'demo.log'), 'last time\n')
  const svc = s.startService({
    name: 'demo', command: process.execPath,
    args: ['-e', "console.log('hello'); setInterval(() => {}, 1000)"],
    cwd: home, env: process.env, dirs, marker: 'node',
  })
  assert.ok(fs.existsSync(path.join(dirs.run, 'demo.pid')))
  await new Promise((r) => setTimeout(r, 300))
  await svc.stop()
  assert.ok(svc.exited)
  assert.match(fs.readFileSync(svc.log, 'utf8'), /hello/)
  assert.equal(fs.readFileSync(`${svc.log}.1`, 'utf8'), 'last time\n')
  assert.equal(fs.existsSync(path.join(dirs.run, 'demo.pid')), false)
})

test('waiting gives up the moment the service dies, naming its log', async () => {
  const dead = { name: 'backend', log: '/h/logs/backend.log', exited: { code: 1 } }
  await assert.rejects(s.waitUntilUp('http://127.0.0.1:9/', { service: dead, ms: 2000 }),
    /backend stopped while starting \(see \/h\/logs\/backend\.log\)/)
})

test('waiting resolves once the address answers', async () => {
  let calls = 0
  const fetchImpl = async () => ({ ok: ++calls >= 3 })
  await s.waitUntilUp('http://x/api/health', { every: 1, fetchImpl })
  assert.equal(calls, 3)
})

/** A service of the test's own: a child that stops when told to. */
function fakeService(name = 'svc') {
  const { EventEmitter } = require('node:events')
  const svc = { name, child: new EventEmitter(), exited: null, stops: 0 }
  svc.die = () => { svc.exited = { code: 1 }; svc.child.emit('exit', 1) }
  svc.stop = async () => { svc.stops++; if (!svc.exited) svc.die() }
  return svc
}
const soon = (ms = 20) => new Promise((r) => setTimeout(r, ms))

test('a service that stops is started again, and again', async () => {
  const launched = []
  const up = []
  const first = fakeService()
  const kept = s.keepRunning(first, async () => { const n = fakeService(); launched.push(n); return n },
    { delays: [1, 1, 1], onUp: (n) => up.push(n) })
  first.die()
  await soon()
  assert.equal(kept.service, launched[0])
  launched[0].die()
  await soon()
  assert.equal(launched.length, 2)
  assert.deepEqual(up, launched)
  await kept.stop()
  assert.equal(launched[1].stops, 1)
  await soon()
  assert.equal(launched.length, 2, 'stopped for good')
})

test('one that keeps stopping, or never comes up, is given up on', async () => {
  let tries = 0
  let gaveUp = 0
  const first = fakeService()
  s.keepRunning(first, async () => { tries++; throw new Error('port taken') },
    { delays: [1, 1, 1], onGiveUp: () => gaveUp++ })
  first.die()
  await soon(60)
  assert.deepEqual([tries, gaveUp], [3, 1])
})

test('stops long apart are each a first one', async () => {
  let gaveUp = 0
  let now = fakeService()
  const kept = s.keepRunning(now, async () => (now = fakeService()),
    { delays: [1, 1], windowMs: 30, onGiveUp: () => gaveUp++ })
  for (let i = 0; i < 5; i++) { now.die(); await soon(45) }
  assert.equal(gaveUp, 0)
  await kept.stop()
})

test('quitting during a restart starts nothing', async () => {
  let tries = 0
  const first = fakeService()
  const kept = s.keepRunning(first, async () => { tries++; return fakeService() }, { delays: [60000] })
  first.die()
  await kept.stop() // at once, not after the minute
  assert.equal(tries, 0)
  // And one coming up as the app quits is stopped too.
  let ready
  const late = fakeService()
  const second = fakeService()
  const other = s.keepRunning(second, () => new Promise((r) => { ready = () => r(late) }), { delays: [1] })
  second.die()
  await soon()
  const stopped = other.stop()
  ready()
  await stopped
  assert.equal(late.stops, 1)
})

test('the last few runs keep their logs', () => {
  const home = tmp()
  const dirs = s.layout(home)
  for (let i = 1; i <= 8; i++) {
    const { fd } = s.openLog(dirs.logs, 'demo')
    fs.writeSync(fd, `run ${i}`)
    fs.closeSync(fd)
  }
  assert.deepEqual(fs.readdirSync(dirs.logs).sort(), ['demo.log', 'demo.log.1', 'demo.log.2', 'demo.log.3', 'demo.log.4', 'demo.log.5'])
  assert.equal(fs.readFileSync(path.join(dirs.logs, 'demo.log.1'), 'utf8'), 'run 7')
  assert.equal(fs.readFileSync(path.join(dirs.logs, 'demo.log.5'), 'utf8'), 'run 3')
})
