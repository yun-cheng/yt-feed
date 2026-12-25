// The extension's player half, as the app builds it for its own window.

const { after, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const player = require('../player')

const made = []
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }) })
const extensionDir = path.resolve(__dirname, '..', '..', 'extension')

function build() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ytfeed-player-'))
  made.push(out)
  return player.buildPlayerExtension({ sourceDir: extensionDir, outDir: out })
}

test("it carries the extension's own stylesheet and volume script, unchanged", () => {
  const out = build()
  for (const name of player.SOURCES) {
    assert.equal(fs.readFileSync(path.join(out, name), 'utf8'),
      fs.readFileSync(path.join(extensionDir, name), 'utf8'), name)
  }
})

test('they run where the browser extension runs them: in YouTube\'s embeds, at document start', () => {
  const ours = JSON.parse(fs.readFileSync(path.join(build(), 'manifest.json'), 'utf8'))
  const theirs = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'))
  const style = (m) => m.content_scripts.find((c) => c.css?.includes('embed.css'))
  const scripts = (m) => m.content_scripts.find((c) => c.js?.includes('embed-boost.js'))
  const pick = ({ matches, all_frames, run_at, world, css, js }) => ({ matches, all_frames, run_at, world, css, js })
  assert.deepEqual(pick(style(ours)), pick(style(theirs)))
  assert.deepEqual(pick(scripts(ours)), pick(scripts(theirs)))
  assert.equal(scripts(ours).world, 'MAIN')
  assert.deepEqual(scripts(ours).js, ['embed-boost.js', 'embed-quality.js'])
})

test("the app's pages get the flag before any of the app's own code runs", () => {
  const out = build()
  const m = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'))
  const marker = m.content_scripts.find((c) => c.js?.includes('marker.js'))
  assert.equal(marker.run_at, 'document_start')
  assert.ok(marker.matches.includes('http://localhost/*'))
  const html = { dataset: {} }
  new Function('document', fs.readFileSync(path.join(out, 'marker.js'), 'utf8'))({ documentElement: html })
  assert.equal(html.dataset.ytfeedEmbedClean, '1')
})

test('each build starts clean', () => {
  const out = build()
  fs.writeFileSync(path.join(out, 'stale.js'), 'old')
  player.buildPlayerExtension({ sourceDir: extensionDir, outDir: out })
  assert.deepEqual(fs.readdirSync(out).sort(), ['embed-boost.js', 'embed-quality.js', 'embed.css', 'manifest.json', 'marker.js'])
})
