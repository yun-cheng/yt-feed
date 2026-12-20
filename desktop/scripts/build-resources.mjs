// Gather what the packaged app carries into build/resources/, which
// electron-builder copies into YT Feed.app/Contents/Resources/:
//
//   python/      a standalone Python with the backend's packages installed
//   backend/app  the backend itself
//   frontend/    the built web app
//   meilisearch  search
//   extension/   the player half of the browser extension (see player.js)
//
// Python and Meilisearch are downloaded once into build/cache/, pinned to a
// version and checked against the checksum their GitHub release publishes, so
// a build is the same build every time. Run by `npm run dist`; on its own:
//
//   node scripts/build-resources.mjs

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { SOURCES: PLAYER_SOURCES } = require('../player.js')

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO = path.resolve(DESKTOP, '..')
const CACHE = path.join(DESKTOP, 'build', 'cache')
const OUT = path.join(DESKTOP, 'build', 'resources')

export const PYTHON = {
  version: '3.14.11',
  url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261211/' +
    'cpython-3.14.11%2B20261211-aarch64-apple-darwin-install_only_stripped.tar.gz',
  sha256: 'fc033ff8bcac2d58601590d86883d681631f3482132c143672e7fc3179954c47',
}
export const MEILI = {
  version: '1.49.0',
  url: 'https://github.com/meilisearch/meilisearch/releases/download/v1.49.0/meilisearch-macos-apple-silicon',
  sha256: '6938db4b6639e6e965edab4fda7efe8fe0cbd4748f28c15bc1e079e108a34fbb',
}
// In requirements.txt for a one-off maintenance script (backend/scripts/), never
// imported by the app, and 110MB installed: mostly a JSON description of every
// Google API there is.
export const LEFT_OUT = ['google-api-python-client']

/** requirements.txt without the packages above. */
export function appRequirements(text) {
  return text.split('\n')
    .filter((line) => !LEFT_OUT.some((name) => line.trim().toLowerCase().startsWith(name)))
    .join('\n')
}

// The player half of the extension: kept in sync with player.js's SOURCES.
export const PLAYER_FILES = [...PLAYER_SOURCES]

const step = (s) => console.log(`- ${s}`)
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts })

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** The file at `url`, from the cache or downloaded into it; refused if its
 *  checksum isn't the pinned one. */
async function fetchPinned({ url, sha256: want }) {
  fs.mkdirSync(CACHE, { recursive: true })
  const file = path.join(CACHE, decodeURIComponent(path.basename(new URL(url).pathname)))
  if (!fs.existsSync(file) || sha256(file) !== want) {
    step(`downloading ${path.basename(file)}`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    fs.writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()))
    fs.renameSync(`${file}.part`, file)
  }
  const got = sha256(file)
  if (got !== want) {
    fs.rmSync(file)
    throw new Error(`${path.basename(file)}: checksum ${got}, expected ${want}`)
  }
  return file
}

/** Copy a tree, leaving out caches and anything a test run left behind. */
function copyTree(from, to) {
  fs.cpSync(from, to, {
    recursive: true,
    filter: (src) => !/(^|\/)(__pycache__|\.pytest_cache|\.DS_Store)$/.test(src),
  })
}

async function python() {
  const tarball = await fetchPinned(PYTHON)
  step(`Python ${PYTHON.version}`)
  run('tar', ['-xzf', tarball, '-C', OUT])  // unpacks as python/
  const bin = path.join(OUT, 'python', 'bin', 'python3')
  step('the backend\'s packages')
  const reqs = path.join(CACHE, 'requirements.txt')
  fs.writeFileSync(reqs, appRequirements(fs.readFileSync(path.join(REPO, 'backend', 'requirements.txt'), 'utf8')))
  run(bin, ['-m', 'pip', 'install', '--quiet', '--no-cache-dir', '--disable-pip-version-check', '-r', reqs])
  // pip is for building, not for running: the app never installs anything.
  run(bin, ['-m', 'pip', 'uninstall', '--quiet', '--yes', 'pip'])
  return bin
}

async function meilisearch() {
  const file = await fetchPinned(MEILI)
  step(`Meilisearch ${MEILI.version}`)
  fs.copyFileSync(file, path.join(OUT, 'meilisearch'))
  fs.chmodSync(path.join(OUT, 'meilisearch'), 0o755)
}

function backend() {
  step('the backend')
  copyTree(path.join(REPO, 'backend', 'app'), path.join(OUT, 'backend', 'app'))
}

function frontend() {
  step('the frontend')
  run('npm', ['run', 'build'], { cwd: path.join(REPO, 'frontend'), stdio: ['ignore', 'ignore', 'inherit'] })
  copyTree(path.join(REPO, 'frontend', 'dist'), path.join(OUT, 'frontend'))
}

function extension() {
  step('the player extension')
  fs.mkdirSync(path.join(OUT, 'extension'), { recursive: true })
  for (const f of PLAYER_FILES) {
    fs.copyFileSync(path.join(REPO, 'extension', f), path.join(OUT, 'extension', f))
  }
}

/** Compile every .py now: the app runs Python with -B, because writing
 *  bytecode into a signed app would break its signature. */
function compile(bin) {
  step('compiling')
  run(bin, ['-m', 'compileall', '-q', '-j', '0', path.join(OUT, 'python', 'lib'), path.join(OUT, 'backend')],
    { stdio: ['ignore', 'ignore', 'inherit'] })
}

export async function buildResources() {
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  const bin = await python()
  await meilisearch()
  backend()
  frontend()
  extension()
  compile(bin)
  return OUT
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await buildResources()
  console.log(`ok: ${OUT}`)
}
