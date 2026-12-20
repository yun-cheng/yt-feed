/**
 * Window settings that follow you from Mac to Mac.
 *
 * Each lives in this page's storage, where its own code reads it at once. A
 * copy goes to the server (`/api/prefs`, the synced `user_settings` table),
 * and the page puts the server's copy back before anything reads it
 * (`restorePrefs`, from main.tsx), so a new Mac opens the way you left the
 * last one.
 *
 * Which copy wins: the one changed last. Each copy carries when it was
 * changed; a value already here before this existed counts as older than any
 * change, so whatever reached the server first stands.
 *
 * Language and theme aren't here: they are server settings already.
 */
import { apiFetch } from './api'

export const SYNCED_PREFS = [
  'ytfeed:caption-prefs',
  'ytfeed:caption-channels',
  'ytfeed:audio-channels',
  'yt_feed_min_quality',
  'ytfeed:danmaku',
  'ytfeed:chat-overlay',
  'ytfeed:chat-names',
  'ytfeed:video-panel-side',
  'yt-feed-audio-v1',
  'yt-feed-focus-mode-v1',
  'watch_statuses',
  'ytfeed:skip-step',
  'ytfeed:speed-badge',
  'ytfeed:speed-badge-pos',
  'ytfeed:tab-manager-playlists',
  'ytfeed:playlists-view',
] as const
export type PrefKey = (typeof SYNCED_PREFS)[number]

// When each was last changed here, ms. Absent: before this existed.
const TIMES_KEY = 'ytfeed:prefs-changed'
const UPLOAD_DELAY_MS = 800
const RESTORE_TIMEOUT_MS = 1500

interface Stamped { v: string; t: number }

function readTimes(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(TIMES_KEY) || '{}')
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}

function writeTime(key: string, t: number) {
  try {
    const times = readTimes()
    times[key] = t
    localStorage.setItem(TIMES_KEY, JSON.stringify(times))
  } catch { /* this visit only */ }
}

function read(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

const waiting = new Map<string, Stamped>()
let timer: ReturnType<typeof setTimeout> | null = null

function send(key: string, s: Stamped, keepalive = false) {
  void apiFetch(`/api/prefs/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: JSON.stringify(s) }),
    keepalive,
    quiet: true,
  }).catch(() => { /* the next change, or the next start, sends it */ })
}

function flush(keepalive = false) {
  if (timer) { clearTimeout(timer); timer = null }
  for (const [key, s] of waiting) send(key, s, keepalive)
  waiting.clear()
}

if (typeof window !== 'undefined') {
  // A change made just before the window closes still goes.
  window.addEventListener('pagehide', () => flush(true))
}

/**
 * Save a setting here and, soon after, on the server. Saving the value it
 * already has does nothing: code that writes its state back on every render
 * isn't a change of mind.
 */
export function savePref(key: PrefKey, value: string) {
  if (read(key) === value) return
  try { localStorage.setItem(key, value) } catch { /* private window: this visit only */ }
  const t = Date.now()
  writeTime(key, t)
  waiting.set(key, { v: value, t })
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => flush(), UPLOAD_DELAY_MS)
}

function parse(raw: unknown): Stamped | null {
  if (typeof raw !== 'string') return null
  try {
    const s = JSON.parse(raw)
    return typeof s?.v === 'string' && typeof s?.t === 'number' ? s : null
  } catch { return null }
}

/**
 * Bring this page's settings in line with the server's, before the app reads
 * them. The newer copy of each wins: the server's is written here, this one is
 * sent. Gives up quietly after a moment: an unreachable server leaves the page
 * as it was.
 */
export async function restorePrefs(timeoutMs = RESTORE_TIMEOUT_MS): Promise<void> {
  let server: Record<string, unknown>
  const ctrl = new AbortController()
  const timeout = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await apiFetch('/api/prefs', { signal: ctrl.signal, quiet: true })
    if (!res.ok) return
    server = await res.json()
  } catch { return } finally { clearTimeout(timeout) }

  const times = readTimes()
  for (const key of SYNCED_PREFS) {
    const theirs = parse(server[key])
    const local = read(key)
    const ours = local === null ? null : { v: local, t: times[key] ?? 0 }
    if (theirs && (!ours || theirs.t >= ours.t)) {
      if (theirs.v !== local) {
        try { localStorage.setItem(key, theirs.v) } catch { /* this visit only */ }
      }
      writeTime(key, theirs.t)
    } else if (ours) {
      send(key, ours)
    }
  }
}
