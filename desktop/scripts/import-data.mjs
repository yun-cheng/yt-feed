// Bring an existing YT Feed data folder into the Mac app: the one the app run
// from the repository uses (data/), or one copied from another Mac.
//
//   node scripts/import-data.mjs [data folder]     default: the repository's data/
//
// Copies, never moves: the folder it reads from is left as it was. Quit the Mac
// app first; it refuses to import into a running app, or over data the app
// already has (move the app's data folder aside if that's what you mean).
//
// What comes over: the database (taken with SQLite's own backup, so the app it
// came from may still be running), the session key, config/ (the YouTube
// sign-in among it), downloads, chat replays and poster frames. What doesn't:
// the search index, which the app rebuilds from the database when it starts,
// and transcription scratch files.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO = path.resolve(DESKTOP, '..')

export const COPIED = ['secret_key', 'config', 'downloads', 'live_chat', 'local_thumbs']
const DB = 'youtube_feed.db'

/** The Mac app's home, as main.js works it out. */
export function appHome(env = process.env) {
  return env.YTFEED_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'YT Feed')
}

async function appRunning(port) {
  try { return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok } catch { return false }
}

export async function importData({ from, home, port = Number(process.env.YTFEED_PORT) || 47800, log = console.log }) {
  const src = path.resolve(from)
  const dest = path.join(home, 'data')
  if (!fs.existsSync(path.join(src, DB))) throw new Error(`${src} has no ${DB}: not a YT Feed data folder`)
  if (await appRunning(port)) throw new Error('The Mac app is running. Quit it (menu bar icon → Quit YT Feed) and try again.')
  if (fs.existsSync(path.join(dest, DB))) {
    throw new Error(`The app already has data in ${dest}. Move that folder aside first if you mean to replace it.`)
  }
  fs.mkdirSync(dest, { recursive: true })

  log(`- the database`)
  execFileSync('/usr/bin/sqlite3', [path.join(src, DB), `.backup '${path.join(dest, DB).replaceAll("'", "''")}'`])
  for (const name of COPIED) {
    if (!fs.existsSync(path.join(src, name))) continue
    log(`- ${name}`)
    fs.cpSync(path.join(src, name), path.join(dest, name), { recursive: true, preserveTimestamps: true })
  }
  return dest
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const from = process.argv[2] || path.join(REPO, 'data')
  const home = appHome()
  try {
    const dest = await importData({ from, home })
    console.log(`ok: ${dest}`)
    console.log('Open YT Feed; it rebuilds search from the database as it starts.')
    const envFile = path.join(REPO, 'backend', '.env')
    if (fs.existsSync(envFile)) {
      // Names only. The app reads no .env, so keys set there have to be
      // entered once in its Settings → Connections.
      const names = fs.readFileSync(envFile, 'utf8').split('\n')
        .map((l) => l.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*\S/)?.[1]).filter(Boolean)
      if (names.length) {
        console.log(`\n${path.relative(process.cwd(), envFile)} sets ${names.join(', ')}.`)
        console.log('The Mac app reads no .env: enter the keys you use in Settings → Connections.')
      }
    }
  } catch (e) {
    console.error(String(e.message || e))
    process.exit(1)
  }
}
