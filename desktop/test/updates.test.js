// The updater (updates.js): which manifests count, which versions are newer,
// where a copy can replace itself, and a whole update, from a signed manifest
// to the new app in the old one's place.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  SWAP_SCRIPT, MAX_UPDATE_BYTES, compareVersions, signManifest, verifyManifest, installTarget, createUpdater,
} = require('../updates')

const keys = crypto.generateKeyPairSync('ed25519')
const PRIVATE = keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
const PUBLIC = keys.publicKey.export({ type: 'spki', format: 'pem' })
const OTHER = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })

const fields = { name: '2026.12.18', version: '2026.12.18', url: 'https://example.com/u.zip', size: 10, sha256: 'a'.repeat(64) }

test('release days compare as days, a second release that day after the first', () => {
  assert.ok(compareVersions('2026.12.18', '2026.12.17') > 0)
  assert.ok(compareVersions('2026.12.17-2', '2026.12.17') > 0)
  assert.ok(compareVersions('2026.12.17.2', '2026.12.17-2') === 0)
  assert.ok(compareVersions('2026.12.17-10', '2026.12.17-9') > 0)
  assert.ok(compareVersions('2027.1.1', '2026.12.31') > 0)
  assert.ok(compareVersions('2026.12.17', '0.1.0') > 0)
  assert.equal(compareVersions('2026.12.17', '2026.12.17'), 0)
})

test('only a manifest signed with the release key counts', () => {
  const m = signManifest(fields, PRIVATE)
  assert.ok(verifyManifest(m, PUBLIC))
  assert.equal(verifyManifest(signManifest(fields, OTHER), PUBLIC), false)
  // Every field the app acts on is covered.
  for (const [k, v] of Object.entries({ name: 'x', version: '2099.1.1', url: 'https://evil.example/u.zip', size: 11, sha256: 'b'.repeat(64) })) {
    assert.equal(verifyManifest({ ...m, [k]: v }, PUBLIC), false, k)
  }
  assert.equal(verifyManifest({ ...m, signature: undefined }, PUBLIC), false)
  assert.equal(verifyManifest(signManifest({ ...fields, url: 'http://example.com/u.zip' }, PRIVATE), PUBLIC), false)
  assert.equal(verifyManifest(null, PUBLIC), false)
  assert.equal(verifyManifest('{}', PUBLIC), false)
})

test('a copy replaces itself only where it can write', () => {
  const yes = () => true
  assert.equal(installTarget('/Applications/YT Feed.app/Contents/MacOS/YT Feed', { writable: yes }), '/Applications/YT Feed.app')
  // A download macOS runs from a read-only copy until it's moved.
  assert.equal(installTarget('/private/var/folders/x/AppTranslocation/1/d/YT Feed.app/Contents/MacOS/YT Feed', { writable: yes }), null)
  assert.equal(installTarget('/Applications/YT Feed.app/Contents/MacOS/YT Feed', { writable: () => false }), null)
  assert.equal(installTarget('/usr/local/bin/electron', { writable: yes }), null)
})

/** A tiny app, ad hoc signed as the real one is, zipped as the workflow does. */
function makeApp(dir, marker) {
  const app = path.join(dir, 'YT Feed.app')
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>YT Feed</string>
<key>CFBundleIdentifier</key><string>app.ytfeed.test</string>
<key>CFBundleShortVersionString</key><string>${marker}</string>
</dict></plist>`)
  fs.copyFileSync('/usr/bin/true', path.join(app, 'Contents', 'MacOS', 'YT Feed'))
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app])
  return app
}

function feed(files) {
  return async (url) => {
    const body = files[url]
    if (body === undefined) return new Response('not found', { status: 404 })
    return new Response(body, { status: 200 })
  }
}

const waitFor = async (fn, ms = 10000) => {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}

test('a whole update: checked, downloaded, verified, staged, and swapped in after quitting', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-update-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.mkdirSync(path.join(tmp, 'Applications'))
  const installed = makeApp(path.join(tmp, 'Applications'), '2026.12.17')
  const build = path.join(tmp, 'build')
  fs.mkdirSync(build)
  makeApp(build, '2026.12.18')
  const zip = path.join(tmp, 'u.zip')
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', path.join(build, 'YT Feed.app'), zip])
  const bytes = fs.readFileSync(zip)
  const zipUrl = 'https://example.com/yt-feed-2026.12.18.zip'
  const manifest = signManifest({
    name: '2026.12.18', version: '2026.12.18', url: zipUrl,
    size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  }, PRIVATE)
  const seen = []
  const u = createUpdater({
    currentVersion: '2026.12.17',
    exePath: path.join(installed, 'Contents', 'MacOS', 'YT Feed'),
    home: path.join(tmp, 'home'),
    publicKeyPem: PUBLIC,
    feedUrl: 'https://example.com/latest-mac.json',
    fetchImpl: feed({ 'https://example.com/latest-mac.json': JSON.stringify(manifest), [zipUrl]: bytes }),
    onChange: (s) => seen.push(s.phase),
    log: () => {},
  })
  assert.equal(u.canInstall, true)
  const s = await u.check()
  assert.equal(s.phase, 'ready', s.error)
  assert.equal(s.name, '2026.12.18')
  assert.deepEqual(seen, ['checking', 'downloading', 'ready'])

  // The app "quits": a stand-in process ends, and the script waits for it.
  const app = spawn('/bin/sleep', ['0.5'])
  assert.equal(u.installOnQuit({ pid: app.pid }), true)
  assert.equal(u.installOnQuit({ pid: app.pid }), false, 'once only')
  const plist = path.join(installed, 'Contents', 'Info.plist')
  await waitFor(() => fs.existsSync(plist) && fs.readFileSync(plist, 'utf8').includes('<string>2026.12.18</string>'))
  await waitFor(() => !fs.existsSync(`${installed}.replaced-by-update`))
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', installed])

  // The version it replaced is kept, and going back swaps it in again.
  const updater = (currentVersion, extra = {}) => createUpdater({
    currentVersion, exePath: path.join(installed, 'Contents', 'MacOS', 'YT Feed'), home: path.join(tmp, 'home'),
    publicKeyPem: PUBLIC, feedUrl: 'https://example.com/latest-mac.json', log: () => {},
    fetchImpl: feed({ 'https://example.com/latest-mac.json': JSON.stringify(manifest), [zipUrl]: bytes }), ...extra,
  })
  const v18 = updater('2026.12.18')
  assert.deepEqual(v18.previous, { name: '2026.12.17', version: '2026.12.17' })
  await v18.goBack()
  const quitting = spawn('/bin/sleep', ['0.3'])
  assert.equal(v18.installOnQuit({ pid: quitting.pid }), true)
  await waitFor(() => fs.existsSync(plist) && fs.readFileSync(plist, 'utf8').includes('<string>2026.12.17</string>'))
  await waitFor(() => !fs.existsSync(`${installed}.replaced-by-update`))
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', installed])

  // The one gone back from isn't installed again by itself, only when asked for.
  const v17 = updater('2026.12.17')
  assert.equal(v17.previous, null, 'one step back, not two')
  await assert.rejects(v17.goBack())
  assert.deepEqual(await v17.check(), { phase: 'skipped', name: '2026.12.18', version: '2026.12.18' })
  assert.equal(v17.installOnQuit(), false)
  assert.equal((await v17.check({ anyway: true })).phase, 'ready')
  // And the next release installs as usual.
  fs.writeFileSync(path.join(tmp, 'home', 'updates', 'skipped'), '2026.12.18')
  const next = signManifest({ ...manifest, name: '2026.12.19', version: '2026.12.19' }, PRIVATE)
  const later = updater('2026.12.17', {
    fetchImpl: feed({ 'https://example.com/latest-mac.json': JSON.stringify(next), [zipUrl]: bytes }),
  })
  assert.equal((await later.check()).phase, 'ready')
})

test('a kept version that isn\'t whole, or isn\'t older, is not gone back to', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-back-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.mkdirSync(path.join(tmp, 'Applications'))
  const installed = makeApp(path.join(tmp, 'Applications'), '2026.12.18')
  const previous = path.join(tmp, 'home', 'updates', 'previous')
  fs.mkdirSync(previous, { recursive: true })
  fs.renameSync(makeApp(tmp, '2026.12.17'), path.join(previous, 'app'))
  const updater = (currentVersion) => createUpdater({
    currentVersion, exePath: path.join(installed, 'Contents', 'MacOS', 'YT Feed'), home: path.join(tmp, 'home'),
    publicKeyPem: PUBLIC, log: () => {},
  })
  assert.equal(updater('2026.12.17').previous, null)
  const u = updater('2026.12.18')
  assert.equal(u.previous.name, '2026.12.17')
  fs.appendFileSync(path.join(previous, 'app', 'Contents', 'Info.plist'), '<!-- changed -->')
  await assert.rejects(u.goBack())
  assert.equal(u.installOnQuit(), false)
  assert.equal(fs.existsSync(path.join(tmp, 'home', 'updates', 'skipped')), false)
})

test('nothing newer, no manifest yet, or a forged one: nothing is downloaded', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-update-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const base = {
    exePath: '/Applications/YT Feed.app/Contents/MacOS/YT Feed', home: tmp, publicKeyPem: PUBLIC,
    feedUrl: 'https://example.com/m.json', writable: () => true, log: () => {},
  }
  const same = signManifest({ ...fields, name: '2026.12.17', version: '2026.12.17' }, PRIVATE)
  let u = createUpdater({ ...base, currentVersion: '2026.12.17', fetchImpl: feed({ 'https://example.com/m.json': JSON.stringify(same) }) })
  assert.equal((await u.check()).phase, 'idle')

  u = createUpdater({ ...base, currentVersion: '2026.12.17', fetchImpl: feed({}) })
  assert.equal((await u.check()).phase, 'idle')

  const forged = signManifest(fields, OTHER)
  u = createUpdater({ ...base, currentVersion: '2026.12.17', fetchImpl: feed({ 'https://example.com/m.json': JSON.stringify(forged) }) })
  const s = await u.check()
  assert.equal(s.phase, 'error')
  assert.match(s.error, /isn't signed/)
  assert.equal(u.installOnQuit(), false)
})

test('a download that isn\'t what was signed is thrown away', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-update-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const m = signManifest({ ...fields, url: 'https://example.com/z.zip', size: 5, sha256: crypto.createHash('sha256').update('hello').digest('hex') }, PRIVATE)
  const u = createUpdater({
    currentVersion: '2026.12.17', exePath: '/Applications/YT Feed.app/Contents/MacOS/YT Feed', home: tmp,
    publicKeyPem: PUBLIC, feedUrl: 'https://example.com/m.json', writable: () => true, log: () => {},
    fetchImpl: feed({ 'https://example.com/m.json': JSON.stringify(m), 'https://example.com/z.zip': 'jello' }),
  })
  const s = await u.check()
  assert.equal(s.phase, 'error')
  assert.match(s.error, /doesn't match/)
  assert.equal(u.installOnQuit(), false)
})

test('a copy that can\'t replace itself is told a new one is out', async () => {
  const m = signManifest(fields, PRIVATE)
  const u = createUpdater({
    currentVersion: '2026.12.17', exePath: '/Volumes/YT Feed/YT Feed.app/Contents/MacOS/YT Feed', home: os.tmpdir(),
    publicKeyPem: PUBLIC, feedUrl: 'https://example.com/m.json', writable: () => false, log: () => {},
    fetchImpl: feed({ 'https://example.com/m.json': JSON.stringify(m) }),
  })
  assert.equal(u.canInstall, false)
  const s = await u.check()
  assert.deepEqual(s, { phase: 'available', name: '2026.12.18', version: '2026.12.18' })
})

test('the signing script signs what the app verifies, and refuses another key', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-sign-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const pubFile = path.join(__dirname, '..', 'update-key.pem')
  if (!fs.existsSync(pubFile)) return t.skip('no desktop/update-key.pem yet (scripts/update-key.mjs makes it)')
  const zip = path.join(tmp, 'z.zip')
  fs.writeFileSync(zip, 'zip bytes')
  const args = ['scripts/sign-update.mjs', '--zip', zip, '--name', '2026.12.18', '--version', '2026.12.18', '--url', 'https://example.com/z.zip']
  const opts = { cwd: path.join(__dirname, '..'), env: { ...process.env, MAC_UPDATE_KEY: OTHER }, stdio: 'pipe' }
  assert.throws(() => execFileSync(process.execPath, args, opts), /another key/)
})

test('a new version\'s first launch is told apart, once', (t) => {
  const { firstLaunchOf } = require('../updates')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-home-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  assert.equal(firstLaunchOf(home, '2026.12.17-2'), true)
  assert.equal(firstLaunchOf(home, '2026.12.17-2'), false)
  assert.equal(firstLaunchOf(home, '2026.12.18'), true)
  assert.equal(firstLaunchOf(home, '2026.12.18'), false)
})

test('a newer release replaces an already-staged update so restarting jumps to latest', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-update-latest-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.mkdirSync(path.join(tmp, 'Applications'))
  const installed = makeApp(path.join(tmp, 'Applications'), 'v1')

  const makeRelease = (ver, marker) => {
    const build = path.join(tmp, `build-${ver}`)
    fs.mkdirSync(build)
    makeApp(build, marker)
    const zip = path.join(tmp, `u-${ver}.zip`)
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', path.join(build, 'YT Feed.app'), zip])
    const bytes = fs.readFileSync(zip)
    const url = `https://example.com/yt-feed-${ver}.zip`
    const manifest = signManifest({
      name: ver, version: ver, url,
      size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    }, PRIVATE)
    return { manifest, url, bytes }
  }

  const r2 = makeRelease('2026.12.18', 'v2')
  const r3 = makeRelease('2026.12.18.2', 'v3')
  const files = {
    'https://example.com/latest-mac.json': JSON.stringify(r2.manifest),
    [r2.url]: r2.bytes,
    [r3.url]: r3.bytes,
  }

  const u = createUpdater({
    currentVersion: '2026.12.17',
    exePath: path.join(installed, 'Contents', 'MacOS', 'YT Feed'),
    home: path.join(tmp, 'home'),
    publicKeyPem: PUBLIC,
    feedUrl: 'https://example.com/latest-mac.json',
    fetchImpl: feed(files),
    log: () => {},
  })

  // First check stages v2.
  let s = await u.check()
  assert.equal(s.phase, 'ready')
  assert.equal(s.version, '2026.12.18')

  // Before restarting, v3 ships: checking again stages v3 directly.
  files['https://example.com/latest-mac.json'] = JSON.stringify(r3.manifest)
  s = await u.check()
  assert.equal(s.phase, 'ready')
  assert.equal(s.version, '2026.12.18.2')

  const app = spawn('/bin/sleep', ['0.3'])
  assert.equal(u.installOnQuit({ pid: app.pid }), true)
  const plist = path.join(installed, 'Contents', 'Info.plist')
  await waitFor(() => fs.existsSync(plist) && fs.readFileSync(plist, 'utf8').includes('<string>v3</string>'))
  // The script sets the replaced one aside after that: the folder is still in use.
  await waitFor(() => !fs.existsSync(`${installed}.replaced-by-update`))
})

test('manifest rejects oversized downloads and download stream aborts when bytes exceed m.size', async (t) => {
  const huge = signManifest({ ...fields, size: MAX_UPDATE_BYTES + 1 }, PRIVATE)
  assert.equal(verifyManifest(huge, PUBLIC), false)

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-oversize-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const m = signManifest({
    ...fields,
    name: '../../escape/2026.12.19',
    url: 'https://example.com/big.zip',
    size: 4,
    sha256: crypto.createHash('sha256').update('abcd').digest('hex'),
  }, PRIVATE)

  let chunksEmitted = 0
  const oversizedStream = new ReadableStream({
    pull(controller) {
      chunksEmitted++
      controller.enqueue(new Uint8Array(1024))
      if (chunksEmitted >= 20) controller.close()
    },
  })
  const u = createUpdater({
    currentVersion: '2026.12.17',
    exePath: '/Applications/YT Feed.app/Contents/MacOS/YT Feed',
    home: tmp,
    publicKeyPem: PUBLIC,
    feedUrl: 'https://example.com/m.json',
    writable: () => true,
    log: () => {},
    fetchImpl: async (url) => {
      if (url === 'https://example.com/m.json') return new Response(JSON.stringify(m), { status: 200 })
      return new Response(oversizedStream, { status: 200 })
    },
  })
  const s = await u.check()
  assert.equal(s.phase, 'error')
  assert.match(s.error, /doesn't match/)
  assert.ok(chunksEmitted < 10, `expected early abort, got ${chunksEmitted} chunks`)
  // No escaped file written outside stageRoot, and stageRoot cleaned up.
  assert.equal(fs.existsSync(path.join(tmp, 'updates', 'stage-2026.12.18')), false)
})

test('manifest name with path separators is sanitized inside stageRoot', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-name-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.mkdirSync(path.join(tmp, 'Applications'))
  const installed = makeApp(path.join(tmp, 'Applications'), 'old')
  const build = path.join(tmp, 'build')
  fs.mkdirSync(build)
  makeApp(build, 'new')
  const zip = path.join(tmp, 'u.zip')
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', path.join(build, 'YT Feed.app'), zip])
  const bytes = fs.readFileSync(zip)
  const zipUrl = 'https://example.com/evil.zip'
  const manifest = signManifest({
    name: '../../outside',
    version: '2026.12.19',
    url: zipUrl,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  }, PRIVATE)
  const u = createUpdater({
    currentVersion: '2026.12.17',
    exePath: path.join(installed, 'Contents', 'MacOS', 'YT Feed'),
    home: path.join(tmp, 'home'),
    publicKeyPem: PUBLIC,
    feedUrl: 'https://example.com/m.json',
    fetchImpl: feed({ 'https://example.com/m.json': JSON.stringify(manifest), [zipUrl]: bytes }),
    log: () => {},
  })
  const s = await u.check()
  assert.equal(s.phase, 'ready', s.error)
  assert.equal(fs.existsSync(path.join(tmp, 'yt-feed-outside.zip')), false)
})

test('hung feed or download requests time out and do not wedge updater busy state', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-timeout-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  let calls = 0
  const u = createUpdater({
    currentVersion: '2026.12.17',
    exePath: '/Applications/YT Feed.app/Contents/MacOS/YT Feed',
    home: tmp,
    publicKeyPem: PUBLIC,
    feedUrl: 'https://example.com/m.json',
    writable: () => true,
    feedTimeoutMs: 50,
    log: () => {},
    fetchImpl: (_url, init) => {
      calls++
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason))
        })
      }
      return Promise.resolve(new Response('not found', { status: 404 }))
    },
  })
  const first = await u.check()
  assert.equal(first.phase, 'error')
  // Subsequent check is not wedged by the timed-out request.
  const second = await u.check()
  assert.equal(second.phase, 'idle')
  assert.equal(calls, 2)
})

test('SWAP_SCRIPT aborts if pid never exits and cleans partial target on rollback', () => {
  assert.match(SWAP_SCRIPT, /if kill -0 "\$pid" 2>\/dev\/null; then exit 1; fi/)
  assert.match(SWAP_SCRIPT, /rm -rf "\$target"\n\s*mv "\$old" "\$target"/)
})
