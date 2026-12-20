// The two processes behind the window: the app's backend (which also serves the
// built frontend) and Meilisearch. Plain Node, no Electron, so it can be tested
// on its own (test/services.test.js).
//
// Both listen on 127.0.0.1 only. Nothing outside this Mac can reach them, which
// is why the app can make whoever opens it the owner without asking for anything
// (see claim in main.js).

const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const DEFAULT_PORT = 47800

/** Where the app keeps what it writes, under one folder: `data/` is what the
 *  backend calls its data directory (the database, downloads, keys), `logs/`
 *  holds each service's output, `run/` the pid files. */
function layout(home) {
  return {
    home,
    data: path.join(home, 'data'),
    logs: path.join(home, 'logs'),
    run: path.join(home, 'run'),
  }
}

/** The ports: the app's, and Meilisearch's one above it. Fixed rather than
 *  picked at random because the Chrome extension has to find the app. */
function ports(env = process.env) {
  const app = Number(env.YTFEED_PORT) || DEFAULT_PORT
  return { app, meili: app + 1 }
}

/** The first executable among `candidates`, then on PATH; null if none.
 *  An app started from the Finder gets a bare PATH (no Homebrew), so its usual
 *  homes are searched as well. */
function findExecutable(name, candidates = [], envPath = process.env.PATH || '') {
  const dirs = [...envPath.split(':'), '/opt/homebrew/bin', '/usr/local/bin']
  for (const file of [...candidates, ...dirs.filter(Boolean).map((d) => path.join(d, name))]) {
    try {
      fs.accessSync(file, fs.constants.X_OK)
      if (fs.statSync(file).isFile()) return file
    } catch { /* next */ }
  }
  return null
}

/** What the app runs, in development: the repository's own backend, its
 *  virtualenv, the built frontend, and the pinned Meilisearch if there is one. */
function devResources(repoRoot, envPath) {
  return {
    python: path.join(repoRoot, 'backend', '.venv', 'bin', 'python'),
    backendDir: path.join(repoRoot, 'backend'),
    spaDir: path.join(repoRoot, 'frontend', 'dist'),
    meili: findExecutable('meilisearch', [path.join(repoRoot, 'bin', 'meilisearch')], envPath),
    extensionDir: path.join(repoRoot, 'extension'),
    packaged: false,
  }
}

/** What the packaged app runs: its own copies, in Contents/Resources (laid out
 *  by scripts/build-resources.mjs). */
function packagedResources(resourcesDir) {
  return {
    python: path.join(resourcesDir, 'python', 'bin', 'python3'),
    backendDir: path.join(resourcesDir, 'backend'),
    spaDir: path.join(resourcesDir, 'frontend'),
    meili: path.join(resourcesDir, 'meilisearch'),
    extensionDir: path.join(resourcesDir, 'extension'),
    packaged: true,
  }
}

/** The backend's environment. Everything it writes goes under `data`; it reads
 *  no `.env` (it runs from the data folder, where there is none) and adopts
 *  nothing from the repository's own `backend/config/`, so a copy run from the
 *  repository starts as clean as one installed from a disk image. */
/** A `node` for yt-dlp to run YouTube's challenge scripts with: the app's own
 *  binary, which Electron runs as plain Node when ELECTRON_RUN_AS_NODE is set.
 *  So a Mac without Homebrew's deno still gets every format. A script rather
 *  than the binary itself, because yt-dlp takes a path and can't set the
 *  variable. */
function writeNodeShim(runDir, execPath) {
  fs.mkdirSync(runDir, { recursive: true })
  const file = path.join(runDir, 'node')
  const quoted = `'${execPath.replaceAll("'", "'\\''")}'`
  fs.writeFileSync(file, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quoted} "$@"\n`, { mode: 0o755 })
  return file
}

function backendEnv({ base = process.env, dataDir, spaDir, port, meiliUrl, nodePath = '', openUrl = '', openToken = '' }) {
  const extraPath = ['/opt/homebrew/bin', '/usr/local/bin']  // ffmpeg, for now
  const pathList = [...(base.PATH || '').split(':').filter(Boolean)]
  for (const p of extraPath) if (!pathList.includes(p)) pathList.push(p)
  return {
    ...base,
    PATH: pathList.join(':'),
    DATA_DIR: dataDir,
    SPA_DIR: spaDir,
    // Where redirects land and what CORS allows. `localhost` rather than
    // 127.0.0.1 because it is the one http address Google signs in to.
    APP_ORIGIN: `http://localhost:${port}`,
    MEILI_URL: meiliUrl,
    SKIP_CONFIG_ADOPTION: '1',
    PYTHONUNBUFFERED: '1',
    // Said in /api/health, so the browser extension opens videos here.
    YTFEED_DESKTOP: '1',
    ...(nodePath ? { YTDLP_NODE_PATH: nodePath } : {}),
    ...(openUrl ? { YTFEED_DESKTOP_OPEN_URL: openUrl } : {}),
    ...(openToken ? { YTFEED_DESKTOP_OPEN_TOKEN: openToken } : {}),
  }
}

function backendArgs({ backendDir, port, packaged = false }) {
  // The packaged app's Python is its own, so nothing of this Mac's Python
  // setup may reach it (-I: no PYTHONPATH, no user site-packages), and it
  // writes no bytecode into the app (-B), which would break the app's
  // signature; the build compiled it all already. -u: -I drops PYTHONUNBUFFERED.
  const python = packaged ? ['-I', '-B', '-u'] : []
  // One worker: the scan scheduler lives in the process (see the Dockerfile).
  return [...python, '-m', 'uvicorn', 'app.main:app', '--app-dir', backendDir,
    '--host', '127.0.0.1', '--port', String(port), '--workers', '1',
    '--timeout-graceful-shutdown', '5']
}

function meiliArgs({ dataDir, port }) {
  return ['--db-path', path.join(dataDir, 'meili'), '--http-addr', `127.0.0.1:${port}`,
    '--env', 'development', '--no-analytics']
}

/** The log for one service, with the previous run's kept beside it. */
function openLog(logsDir, name) {
  fs.mkdirSync(logsDir, { recursive: true })
  const file = path.join(logsDir, `${name}.log`)
  try { fs.renameSync(file, `${file}.1`) } catch { /* first run */ }
  return { file, fd: fs.openSync(file, 'a') }
}

/** What a pid is running, or "" if it isn't. */
function commandOf(pid) {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  } catch { return '' }
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))
function syncSleep(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms)
}

function isPidAlive(pid, kill) {
  try {
    kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function signalProcessGroup(pid, signal, kill = process.kill) {
  if (kill === process.kill && process.platform !== 'win32') {
    try {
      kill(-pid, signal)
      return
    } catch (err) {
      if (err?.code !== 'ESRCH') throw err
    }
  }
  kill(pid, signal)
}

/** Currently running services spawned by this process, tracked from spawn time
 *  so an early quit during startup still shuts down partial services cleanly. */
const activeServices = new Set()

function hasActive() {
  return activeServices.size > 0
}

function stopAll(graceMs = 7000) {
  return Promise.all([...activeServices].map((svc) => svc.stop(graceMs)))
}

/** Stop what a previous run left behind, if it didn't get to stop it itself
 *  (the app was force-quit, or crashed). Only a process still running the
 *  command it was started with: a recycled pid belongs to someone else.
 *  Waits briefly for the stale process to exit before spawning a replacement,
 *  escalating to SIGKILL if it refuses to leave. */
function reapStale(runDir, name, marker, {
  ps = commandOf, kill = process.kill, waitMs = 2500, pollMs = 50, sleep = syncSleep,
} = {}) {
  const file = path.join(runDir, `${name}.pid`)
  let pid
  try { pid = Number(fs.readFileSync(file, 'utf8').trim()) } catch { return false }
  fs.rmSync(file, { force: true })
  if (!pid || !ps(pid).includes(marker)) return false
  try {
    signalProcessGroup(pid, 'SIGTERM', kill)
  } catch {
    return false
  }
  const deadline = Date.now() + waitMs
  while (isPidAlive(pid, kill)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      try { signalProcessGroup(pid, 'SIGKILL', kill) } catch { /* exited */ }
      break
    }
    sleep(Math.min(pollMs, remaining))
  }
  return true
}

/** Start one service. Its output goes to its log; its pid to `run/`. */
function startService({ name, command, args, cwd, env, dirs, marker }) {
  reapStale(dirs.run, name, marker)
  const { file, fd } = openLog(dirs.logs, name)
  const detached = process.platform !== 'win32'
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', fd, fd], detached })
  fs.closeSync(fd)
  fs.mkdirSync(dirs.run, { recursive: true })
  if (child.pid) fs.writeFileSync(path.join(dirs.run, `${name}.pid`), String(child.pid))
  let exited = null
  let stopping = null
  const killTree = (signal) => {
    if (detached && child.pid) {
      try {
        process.kill(-child.pid, signal)
        return
      } catch (err) {
        if (err?.code === 'ESRCH') return
      }
    }
    child.kill(signal)
  }
  const svc = {
    name, child, log: file,
    get exited() { return exited },
    /** SIGTERM, then SIGKILL if it hasn't gone in `graceMs`. */
    stop(graceMs = 7000) {
      if (exited) return Promise.resolve()
      if (stopping) return stopping
      stopping = new Promise((resolve) => {
        const done = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(() => { try { killTree('SIGKILL') } catch { /* gone */ } }, graceMs)
        child.once('exit', done)
        try { killTree('SIGTERM') } catch { done() }
      })
      return stopping
    },
  }
  activeServices.add(svc)
  child.on('exit', (code, signal) => {
    exited = { code, signal }
    activeServices.delete(svc)
    fs.rmSync(path.join(dirs.run, `${name}.pid`), { force: true })
  })
  child.on('error', () => {
    exited = exited || { code: -1, signal: null }
    activeServices.delete(svc)
  })
  return svc
}

/** Resolve once `url` answers 200; reject if `service` dies first, `signal` aborts, or `ms` pass. */
async function waitUntilUp(url, { service, ms = 60000, every = 200, fetchImpl = fetch, signal = null } = {}) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (signal?.aborted) throw new Error('startup canceled')
    if (service?.exited) {
      throw new Error(`${service.name} stopped while starting (see ${service.log})`)
    }
    try {
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(2000)])
        : AbortSignal.timeout(2000)
      const r = await fetchImpl(url, { signal: reqSignal })
      if (r.ok) return
    } catch { /* not yet */ }
    if (signal?.aborted) throw new Error('startup canceled')
    await new Promise((r) => setTimeout(r, every))
  }
  throw new Error(`${service ? service.name : url} didn't start within ${Math.round(ms / 1000)}s` +
    (service ? ` (see ${service.log})` : ''))
}

/** Start both, Meilisearch first so the backend's startup reindex finds it.
 *  Search is optional: without the binary, or if it won't come up, the app
 *  still starts and search returns nothing. */
async function startAll({ home, resources, env = process.env, execPath = null, openUrl = '', openToken = '', signal = null }) {
  const dirs = layout(home)
  fs.mkdirSync(dirs.data, { recursive: true })
  const p = ports(env)
  const meiliUrl = `http://127.0.0.1:${p.meili}`
  const started = []

  if (signal?.aborted) throw new Error('startup canceled')

  if (resources.meili) {
    const meili = startService({
      name: 'meili', command: resources.meili,
      args: meiliArgs({ dataDir: dirs.data, port: p.meili }),
      // Meilisearch writes dumps and snapshots into its working directory.
      cwd: dirs.data, env, dirs, marker: 'meilisearch',
    })
    started.push(meili)
    try {
      await waitUntilUp(`${meiliUrl}/health`, { service: meili, ms: 15000, signal })
    } catch (e) {
      if (signal?.aborted) {
        await Promise.all(started.map((s) => s.stop()))
        throw e
      }
      /* search is optional */
    }
  }

  if (signal?.aborted) {
    await Promise.all(started.map((s) => s.stop()))
    throw new Error('startup canceled')
  }

  const backend = startService({
    name: 'backend', command: resources.python,
    args: backendArgs({ backendDir: resources.backendDir, port: p.app, packaged: resources.packaged }),
    cwd: dirs.data,
    env: backendEnv({
      base: env, dataDir: dirs.data, spaDir: resources.spaDir, port: p.app, meiliUrl,
      nodePath: execPath ? writeNodeShim(dirs.run, execPath) : '',
      openUrl, openToken,
    }),
    dirs, marker: 'uvicorn',
  })
  started.push(backend)
  try {
    await waitUntilUp(`http://127.0.0.1:${p.app}/api/health`, { service: backend, ms: 90000, signal })
  } catch (e) {
    await Promise.all(started.map((s) => s.stop()))
    throw e
  }
  if (signal?.aborted) {
    await Promise.all(started.map((s) => s.stop()))
    throw new Error('startup canceled')
  }
  return {
    dirs, ports: p, backend, services: started,
    url: `http://localhost:${p.app}`,
    stop: () => Promise.all(started.map((s) => s.stop())),
  }
}

module.exports = {
  DEFAULT_PORT, layout, ports, findExecutable, devResources, packagedResources, backendEnv, backendArgs,
  meiliArgs, writeNodeShim, reapStale, startService, waitUntilUp, startAll, hasActive, stopAll,
}
