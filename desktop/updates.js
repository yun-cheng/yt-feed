// Updating the Mac app from its GitHub releases.
//
// Each release (.github/workflows/release.yml) carries the app as a zip and a
// manifest, latest-mac.json, naming the version, the zip's address, size and
// SHA-256, signed with an Ed25519 key only the workflow holds (the
// MAC_UPDATE_KEY secret; scripts/update-key.mjs makes it). The app holds the
// public half (update-key.pem) and checks the newest release's manifest:
//
//   1. the signature, so only a manifest the workflow signed counts;
//   2. that its version is newer than this one;
//   3. the zip it downloads, against the signed size and SHA-256;
//   4. the app inside, with codesign, before it's staged.
//
// A staged update replaces the app when it quits: a small script waits for
// this process to end, swaps the new app in and, for "Restart to Update",
// opens it. A file this app downloads itself carries no quarantine flag, so
// the new copy opens without macOS's "Open Anyway" step.
//
// The app it replaces is kept (updates/previous), so Settings can go back to it.
// The version you went back from is then left alone (updates/skipped) until you
// ask for it; the next one installs as usual.
//
// Apple's own updater (Squirrel, behind electron-updater) installs only apps
// signed with a paid Developer ID; this app is signed ad hoc, hence this.
//
// Nothing here imports Electron, so the tests can run it under plain Node.

const { execFile, execFileSync, spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { promisify } = require('node:util')

const run = promisify(execFile)

const FEED = 'https://github.com/yun-cheng/yt-feed/releases/latest/download/latest-mac.json'
const RELEASES = 'https://github.com/yun-cheng/yt-feed/releases/latest'
const FIRST_CHECK_MS = 30 * 1000
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
const MAX_UPDATE_BYTES = 512 * 1024 * 1024
const FEED_TIMEOUT_MS = 30 * 1000
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000

/** Release versions are days: 2026.12.17, then 2026.12.17-2 (or .2) for a
 *  second that day. Compared part by part as numbers; a longer one is newer
 *  when the rest agree, so 2026.12.17-2 follows 2026.12.17 (semver would put
 *  it before). Negative, zero or positive, like a sort comparator. */
function compareVersions(a, b) {
  const parts = (v) => String(v).split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0)
  const x = parts(a)
  const y = parts(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (i >= x.length) return -1
    if (i >= y.length) return 1
    if (x[i] !== y[i]) return x[i] - y[i]
  }
  return 0
}

/** What the signature covers: every field the app acts on, in a fixed order. */
function payload(m) {
  return JSON.stringify([m.name, m.version, m.url, m.size, m.sha256])
}

/** A manifest for the zip, signed with the private key (PEM). Run by the
 *  release workflow, through scripts/sign-update.mjs. */
function signManifest({ name, version, url, size, sha256 }, privateKeyPem) {
  const m = { name, version, url, size, sha256 }
  const signature = crypto.sign(null, Buffer.from(payload(m)), crypto.createPrivateKey(privateKeyPem))
  return { ...m, signature: signature.toString('base64') }
}

/** Whether `m` is a manifest the workflow signed. Never throws. */
function verifyManifest(m, publicKeyPem) {
  try {
    if (!m || typeof m !== 'object') return false
    if (typeof m.name !== 'string' || typeof m.version !== 'string') return false
    if (typeof m.url !== 'string' || !m.url.startsWith('https://')) return false
    if (!Number.isSafeInteger(m.size) || m.size <= 0 || m.size > MAX_UPDATE_BYTES) return false
    if (!/^[0-9a-f]{64}$/.test(m.sha256 || '')) return false
    return crypto.verify(null, Buffer.from(payload(m)), crypto.createPublicKey(publicKeyPem),
      Buffer.from(String(m.signature || ''), 'base64'))
  } catch {
    return false
  }
}

/** The .app this executable belongs to, if an update could replace it; else
 *  null. Not when macOS runs it from a read-only copy (App Translocation, for a
 *  download not yet moved), from the disk image, or from a folder this user
 *  can't write to: those get "download it" instead. */
function installTarget(exePath, { writable = isWritable } = {}) {
  const at = exePath.indexOf('.app/')
  if (at < 0) return null
  const app = exePath.slice(0, at + 4)
  if (app.includes('/AppTranslocation/')) return null
  if (!writable(app) || !writable(path.dirname(app))) return null
  return app
}

function isWritable(p) {
  try { fs.accessSync(p, fs.constants.W_OK); return true } catch { return false }
}

/** The version of an app on disk, or '' if it can't be read. */
function versionOf(app) {
  try {
    return execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
      path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch { return '' }
}

/** The script that swaps the staged app in once this process has quit. Paths
 *  come in as arguments, never pasted into the script. The old app stays until
 *  the new one is in place, and is put back if the move fails; then it's kept at
 *  `keep`, or deleted without one. */
const SWAP_SCRIPT = `#!/bin/bash
pid="$1"; staged="$2"; target="$3"; relaunch="$4"; keep="$5"
for _ in $(seq 1 600); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$pid" 2>/dev/null; then exit 1; fi
old="$target.replaced-by-update"
rm -rf "$old"
if mv "$target" "$old"; then
  if mv "$staged" "$target"; then
    if [ -n "$keep" ]; then
      rm -rf "$keep"
      mkdir -p "$(dirname "$keep")" && mv "$old" "$keep"
    fi
    rm -rf "$old"
  else
    rm -rf "$target"
    mv "$old" "$target"
  fi
fi
xattr -dr com.apple.quarantine "$target" 2>/dev/null
if [ "$relaunch" = "1" ]; then open "$target"; fi
`

/** Whether this is the first launch of `version` in `home` (and remembers
 *  it). The app then empties the window's cache: a page an older version
 *  cached could otherwise keep running in place of the new one. */
function firstLaunchOf(home, version) {
  const file = path.join(home, 'last-version')
  let last = ''
  try { last = fs.readFileSync(file, 'utf8').trim() } catch { /* first launch ever */ }
  if (last === version) return false
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(file, version)
  return true
}

/**
 * The updater. `onChange(state)` hears every change of `state`:
 *
 *   { phase: 'idle' | 'checking' | 'downloading' | 'ready' | 'available' | 'skipped' | 'error',
 *     name?, version?, error? }
 *
 * 'ready': staged, replaced on quit. 'available': newer, but this copy can't
 * replace itself (see installTarget), so the user downloads it. 'skipped':
 * newer, but the one the user went back from (goBack).
 */
function createUpdater({
  currentVersion, exePath, home, publicKeyPem, feedUrl = FEED,
  fetchImpl = fetch, onChange = () => {}, log = console.error, writable,
  feedTimeoutMs = FEED_TIMEOUT_MS, downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
}) {
  const dir = path.join(home, 'updates')
  const target = installTarget(exePath, { writable })
  // Not named .app: macOS would list a second YT Feed, and could hand it links.
  const kept = path.join(dir, 'previous', 'app')
  const skipFile = path.join(dir, 'skipped')
  const keptVersion = target ? versionOf(kept) : ''
  // Only an older one: after a copy of the app put in place by hand, what's
  // kept may be this version or a newer one.
  const previous = keptVersion && compareVersions(keptVersion, currentVersion) < 0
    ? { name: keptVersion.replace('-', '.'), version: keptVersion } : null
  let goingBack = false
  let state = { phase: 'idle' }
  let staged = null   // the verified app, waiting in dir
  let stagedVersion = null
  let stagedName = null
  let busy = null
  let installed = false
  let timers = []

  const set = (next) => { state = next; onChange(state) }

  async function download(m) {
    // Stage into a version-specific directory so a newer download never
    // destroys an already-verified staged update if it fails mid-way.
    const safeVersion = m.version.replace(/[^0-9A-Za-z._-]/g, '_')
    const safeName = m.name.replace(/[^0-9A-Za-z._-]/g, '_')
    const stageRoot = path.join(dir, `stage-${safeVersion}`)
    fs.rmSync(stageRoot, { recursive: true, force: true })
    fs.mkdirSync(stageRoot, { recursive: true })
    const zip = path.join(stageRoot, `yt-feed-${safeName}.zip`)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error(`download timed out after ${downloadTimeoutMs}ms`)), downloadTimeoutMs)
    try {
      const res = await fetchImpl(m.url, { signal: ctrl.signal })
      if (!res.ok || !res.body) throw new Error(`download: HTTP ${res.status}`)
      const hash = crypto.createHash('sha256')
      let size = 0
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          size += chunk.length
          if (size > m.size) {
            cb(new Error('the download doesn\'t match the signed manifest'))
            return
          }
          hash.update(chunk)
          cb(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(res.body), limiter, fs.createWriteStream(zip))
      if (size !== m.size || hash.digest('hex') !== m.sha256) {
        throw new Error('the download doesn\'t match the signed manifest')
      }
      const out = path.join(stageRoot, 'unpacked')
      await run('/usr/bin/ditto', ['-x', '-k', zip, out])
      fs.rmSync(zip, { force: true })
      const app = path.join(out, path.basename(target))
      if (!fs.existsSync(path.join(app, 'Contents', 'Info.plist'))) {
        throw new Error('the update has no app in it')
      }
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
      return { app, stageRoot }
    } catch (err) {
      fs.rmSync(stageRoot, { recursive: true, force: true })
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  /** Look for a newer release, and stage it if this copy can replace itself.
   *  Even when an update is already staged, re-checking picks up any newer
   *  release that came out since so restarting jumps straight to the latest.
   *  `anyway` takes the one the user went back from, too.
   *  Resolves to the state it ends in; never rejects. */
  function check({ anyway = false } = {}) {
    if (busy) return busy
    const hadStaged = Boolean(staged)
    busy = (async () => {
      if (!hadStaged) set({ phase: 'checking' })
      const feedCtrl = new AbortController()
      const feedTimer = setTimeout(() => feedCtrl.abort(new Error(`feed check timed out after ${feedTimeoutMs}ms`)), feedTimeoutMs)
      try {
        const res = await fetchImpl(feedUrl, {
          cache: 'no-store',
          signal: feedCtrl.signal,
        })
        clearTimeout(feedTimer)
        // No manifest yet (a release made without the signing key): nothing to do.
        if (res.status === 404) {
          if (!hadStaged) set({ phase: 'idle' })
          return state
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const m = await res.json()
        if (!verifyManifest(m, publicKeyPem)) throw new Error('the update isn\'t signed by this app\'s release key')
        const baseline = stagedVersion || currentVersion
        if (compareVersions(m.version, baseline) <= 0) {
          if (!hadStaged) set({ phase: 'idle' })
          return state
        }
        if (anyway) fs.rmSync(skipFile, { force: true })
        const skipped = readSkipped()
        if (skipped && compareVersions(m.version, skipped) <= 0) {
          if (!hadStaged) set({ phase: 'skipped', name: m.name, version: m.version })
          return state
        }
        if (!target) { set({ phase: 'available', name: m.name, version: m.version }); return state }
        set({ phase: 'downloading', name: m.name, version: m.version })
        const prevRoot = staged ? path.dirname(path.dirname(staged)) : null
        const next = await download(m)
        staged = next.app
        stagedVersion = m.version
        stagedName = m.name
        if (prevRoot && prevRoot !== next.stageRoot && prevRoot.startsWith(dir + path.sep)) {
          fs.rmSync(prevRoot, { recursive: true, force: true })
        }
        set({ phase: 'ready', name: m.name, version: m.version })
      } catch (e) {
        log('update:', e)
        if (hadStaged && staged) {
          set({ phase: 'ready', name: stagedName, version: stagedVersion })
        } else {
          set({ phase: 'error', error: String(e && e.message ? e.message : e) })
        }
      } finally {
        clearTimeout(feedTimer)
        busy = null
      }
      return state
    })()
    return busy
  }

  function readSkipped() {
    try { return fs.readFileSync(skipFile, 'utf8').trim() } catch { return '' }
  }

  /** Have the next quit put the previous version back in place of this one,
   *  and leave this one alone from then on. Rejects if the kept app isn't whole. */
  async function goBack() {
    if (!previous) throw new Error('There is no earlier version to go back to.')
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', kept])
    fs.writeFileSync(skipFile, currentVersion)
    goingBack = true
  }

  /** Swap the staged app in once this process exits, or the previous one after
   *  goBack(); `relaunch` opens it after. Called as the app quits. Once only;
   *  false if there's nothing to swap in. */
  function installOnQuit({ relaunch = false, pid = process.pid } = {}) {
    const next = goingBack ? kept : staged
    if (!next || !target || installed) return false
    installed = true
    fs.mkdirSync(dir, { recursive: true })
    const script = path.join(dir, 'swap.sh')
    fs.writeFileSync(script, SWAP_SCRIPT, { mode: 0o755 })
    // Going back leaves nothing to go back to: this version was the trouble.
    spawn('/bin/bash', [script, String(pid), next, target, relaunch ? '1' : '0', goingBack ? '' : kept], {
      detached: true, stdio: 'ignore',
    }).unref()
    return true
  }

  /** Check soon after launch, then every few hours. */
  function schedule() {
    timers.push(setTimeout(() => void check(), FIRST_CHECK_MS))
    timers.push(setInterval(() => void check(), CHECK_EVERY_MS))
    for (const t of timers) t.unref?.()
  }

  function stop() { for (const t of timers) clearTimeout(t); timers = [] }

  return { check, goBack, previous, installOnQuit, schedule, stop, get state() { return state }, canInstall: Boolean(target) }
}

module.exports = {
  FEED, RELEASES, SWAP_SCRIPT, MAX_UPDATE_BYTES, FEED_TIMEOUT_MS, DOWNLOAD_TIMEOUT_MS,
  compareVersions, firstLaunchOf, payload, signManifest, verifyManifest, installTarget, createUpdater,
}
