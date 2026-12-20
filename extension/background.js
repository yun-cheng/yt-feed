/*
 * The two things a content script can't do: talk to the app's API, and remember
 * anything past a page load.
 *
 * A fetch from `open-in-app.js` carries `Origin: https://www.youtube.com`, and
 * the API allows the app's own origin only — so the browser blocks the reply.
 * Fetches from here don't go through CORS at all: the extension's own
 * `host_permissions` are the check instead.
 *
 * This worker owns the configuration too — the app's address and the API key,
 * set on the options page. `open-in-app.js` asks for the address rather than
 * holding its own copy: a duplicated constant meant the button could open the
 * wrong port while saving still worked, which reads as a baffling bug.
 */
const CONFIG_KEY = 'config'
const DEFAULT_ORIGIN = 'http://localhost:5173'
// Where the Mac app always listens (desktop/services.js). Tried FIRST so the
// Mac app wins whenever it is running, even with a web dev server beside it;
// falls back to the configured address when the Mac app is closed.
const MAC_APP_ORIGIN = 'http://localhost:47800'
// Where the local dev Mac app listens (`mac-app-dev.md`). Checked alongside
// MAC_APP_ORIGIN and the web app for YouTube Home sync so a running installed
// Mac app never blocks syncing into a dev Mac app or web server.
const DEV_MAC_APP_ORIGIN = 'http://localhost:47820'
// Hash fragment tagged onto YouTube links opened deliberately in the browser
// ("Open on YouTube", "Open Link in Browser" from the Mac app) so they stay
// in Chrome rather than looping back into YT Feed.
const BROWSER_HASH = '#ytfeed-web'
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const YOUTUBE_VIDEO_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com'])

function assertVideoId(videoId) {
  if (typeof videoId !== 'string' || !VIDEO_ID_RE.test(videoId)) {
    throw new Error('Invalid video id')
  }
  return videoId
}

function assertPlaylistId(playlistId) {
  if (typeof playlistId === 'number' && Number.isSafeInteger(playlistId) && playlistId > 0) {
    return String(playlistId)
  }
  if (typeof playlistId === 'string' && PLAYLIST_ID_RE.test(playlistId)) {
    return playlistId
  }
  throw new Error('Invalid playlist id')
}

function originOfSender(sender) {
  if (typeof sender?.origin === 'string' && sender.origin && sender.origin !== 'null') {
    try { return new URL(sender.origin).origin } catch { /* fall through */ }
  }
  if (typeof sender?.url === 'string' && sender.url) {
    try { return new URL(sender.url).origin } catch { /* ignore */ }
  }
  return null
}

/*
 * The API key says WHOSE app this is — whose history a video you watch on
 * youtube.com is recorded in, whose Watch Later the save button reaches.
 * Without one the app still answers if it holds exactly one account, which is
 * the ordinary case and keeps a single-person install working unconfigured.
 *
 * You shouldn't have to set either of these. `marker.js` runs on the app's own
 * pages, where a fetch is same-origin and carries the session cookie, and hands
 * both over the first time you open the app — see `app-identity` below. The
 * options page is the fallback for what that can't reach.
 */
let configMemo = null // { origin, apiKey, interceptVideos }

async function config() {
  if (configMemo) return configMemo
  const stored = (await chrome.storage.local.get(CONFIG_KEY))[CONFIG_KEY] || {}
  configMemo = {
    origin: stored.origin || DEFAULT_ORIGIN,
    apiKey: stored.apiKey || '',
    interceptVideos: stored.interceptVideos !== false,
  }
  return configMemo
}

async function syncActionBadge(enabled) {
  if (!chrome.action?.setBadgeText) return
  try {
    await chrome.action.setBadgeText({ text: enabled ? '' : 'OFF' })
    if (!enabled && chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: '#555555' })
    }
    if (chrome.action.setTitle) {
      await chrome.action.setTitle({
        title: enabled
          ? 'YT Feed companion — YouTube videos open in YT Feed (click to pause)'
          : 'YT Feed companion — paused, YouTube videos stay in Chrome (click to resume)',
      })
    }
  } catch { /* ignore in test stubs */ }
}

// The options page writes the whole object at once, so one change event is one
// coherent config — and dropping the memo is enough to pick it up.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[CONFIG_KEY]) return
  const prev = changes[CONFIG_KEY].oldValue || {}
  const next = changes[CONFIG_KEY].newValue || {}
  configMemo = null
  void syncActionBadge(next.interceptVideos !== false)
  // Toggling link interception alone keeps the same account and target caches.
  if (prev.origin === next.origin && prev.apiKey === next.apiKey) return
  targetMemo = null
  // Everything cached below belongs to whoever the key named a moment ago.
  // Both layers have to go, not just the in-memory one: the stored copy is
  // what a fetch falls back to when the app is unreachable, so leaving it
  // would show the previous person's Watch Later ticks to the next.
  memo = channelMemo = playlistMemo = syncMemo = null
  chrome.storage.local.remove([STORE_KEY, CHANNELS_KEY, PLAYLISTS_KEY, SYNC_KEY])
})

/*
 * Adopt the identity the app's own page just handed us.
 *
 * Trusted because of where it comes from: `marker.js` only runs on origins in
 * this extension's `host_permissions`, and it only ever forwards what that
 * origin's own API returned to a session it already had. A page that isn't the
 * app has nothing to send, and a signed-out one has nothing to send either.
 *
 * The newest answer wins. If two people share a browser profile, the extension
 * belongs to whoever opened the app last — which is the same answer the app
 * itself would give that browser.
 */
async function adoptIdentity(rawOrigin, apiKey, sender = null) {
  if (typeof apiKey !== 'string' || !apiKey) return false
  const senderOrigin = originOfSender(sender)
  let origin
  try {
    const u = new URL(senderOrigin || rawOrigin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    origin = u.origin
  } catch {
    return false
  }
  if (senderOrigin && rawOrigin) {
    try {
      if (new URL(rawOrigin).origin !== senderOrigin) return false
    } catch {
      return false
    }
  }

  const current = await config()
  const isFixedDesktop = origin === MAC_APP_ORIGIN || origin === DEV_MAC_APP_ORIGIN
  const allowed = origin === current.origin || isFixedDesktop || !current.apiKey
  if (!allowed) return false

  const seen = await probe(origin)
  if (!seen) return false
  if (isFixedDesktop && origin !== current.origin && !seen.desktop) return false

  if (current.origin === origin && current.apiKey === apiKey) return false
  configMemo = { ...current, origin, apiKey }
  await chrome.storage.local.set({ [CONFIG_KEY]: configMemo })
  return true
}

/*
 * Which app actually answers: the Mac app first, then the configured web
 * address, and whether it IS the Mac app (its /api/health says so), which
 * decides how a video is opened.
 *
 * The API key goes only to the address it was set for. The Mac app found on
 * its fixed port gets none, and answers as its one account, which is what a
 * single-person install does without a key anyway.
 *
 * Remembered for a minute, and forgotten the moment a request fails, so the
 * app being quit or started shows up on the next click rather than an hour on.
 */
const TARGET_TTL_MS = 60 * 1000
let targetMemo = null // { origin, apiKey, desktop, reachable, at }

async function probe(origin) {
  try {
    const res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    if (!body || body.status !== 'ok' || typeof body.desktop !== 'boolean') return null
    return { desktop: body.desktop === true }
  } catch {
    return null
  }
}

async function target() {
  if (targetMemo && Date.now() - targetMemo.at < TARGET_TTL_MS) return targetMemo
  const { origin, apiKey } = await config()
  // If neither answers, stay on the configured one with `reachable: false`:
  // manual buttons still report the app is closed, and automatic link
  // interception lets YouTube load normally in Chrome.
  let found = { origin, apiKey, desktop: false, reachable: false }
  for (const candidate of new Set([MAC_APP_ORIGIN, origin])) {
    const seen = await probe(candidate)
    if (!seen) continue
    // Only auto-pick the fixed Mac-app port when it identifies itself as the
    // desktop app, so an unrelated service on :47800 can't hijack the extension.
    if (candidate === MAC_APP_ORIGIN && candidate !== origin && !seen.desktop) continue
    found = {
      origin: candidate,
      apiKey: candidate === origin ? apiKey : '',
      desktop: seen.desktop,
      reachable: true,
    }
    break
  }
  targetMemo = { ...found, at: Date.now() }
  return targetMemo
}

/** `fetch` against the app, carrying whoever this browser is configured as. */
async function api(path, init = {}) {
  const { origin, apiKey } = await target()
  const headers = { ...(init.headers || {}) }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  try {
    return await fetch(`${origin}${path}`, { ...init, headers })
  } catch (err) {
    targetMemo = null
    throw err
  }
}

/* Long enough that a browse session costs one request, short enough that
 * saving something in the app shows up on YouTube while you're still there. */
const FRESH_MS = 60_000

const STORE_KEY = 'savedIds'

/*
 * What's on the Watch Later list, so hovering a card can say "already saved"
 * without a round trip.
 *
 * The list itself is the cache — not a private tally of what this extension
 * saved. That would be wrong twice over: blind to anything saved in the app,
 * and still claiming "saved" after you removed something there. The whole list
 * is one small GET, so there's nothing to gain by tracking a subset of it.
 *
 * Two layers, because an MV3 service worker is evicted after ~30s idle and
 * takes `memo` with it: `chrome.storage.local` survives that, and survives the
 * app being closed. It's a display hint either way — every save goes to the
 * API, which is the thing that actually decides.
 */
let memo = null // { ids: string[], at: number }

async function savedIds(force = false) {
  if (!force && memo && Date.now() - memo.at < FRESH_MS) return memo.ids
  try {
    const res = await api('/api/watch-later')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const ids = (await res.json()).map((v) => v.youtube_id)
    memo = { ids, at: Date.now() }
    await chrome.storage.local.set({ [STORE_KEY]: ids })
    return ids
  } catch {
    // The app isn't running. Last known list beats no list — and stamping it
    // like a fresh answer is deliberate, so a closed app costs one failed
    // request a minute rather than one per hover.
    const stored = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY] || []
    memo = { ids: stored, at: Date.now() }
    return stored
  }
}

/** Record a save locally too, so the tick survives a scroll past the card. */
async function remember(videoId) {
  const ids = await savedIds()
  if (ids.includes(videoId)) return
  memo = { ids: [...ids, videoId], at: memo?.at ?? Date.now() }
  await chrome.storage.local.set({ [STORE_KEY]: memo.ids })
}

async function saveWatchLater(videoId) {
  const id = assertVideoId(videoId)
  const res = await api(`/api/watch-later/by-id/${id}`, { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  if (data.saved) await remember(id)
  return data
}

/*
 * The playlists this account has, so the save-to menu is drawn the instant it
 * opens rather than after a round trip. Same two-layer cache as the Watch Later
 * list above, for the same two reasons: an MV3 worker is evicted after ~30s
 * idle, and a menu that can't draw until the app answers is a menu that flashes.
 *
 * Names and counts only. The cover thumbnails the app's own save-to menu shows
 * would be a dozen images per open, and this menu sits on someone else's page —
 * it has to be small enough to appear without a layout of its own.
 */
const PLAYLISTS_KEY = 'playlists'
let playlistMemo = null // { list: [{id, name, item_count}], at: number }

async function playlists(force = false) {
  if (!force && playlistMemo && Date.now() - playlistMemo.at < FRESH_MS) {
    return playlistMemo.list
  }
  try {
    const res = await api('/api/playlists')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const list = (await res.json()).map((p) => ({
      id: p.id, name: p.name, item_count: p.item_count,
    }))
    playlistMemo = { list, at: Date.now() }
    await chrome.storage.local.set({ [PLAYLISTS_KEY]: list })
    return list
  } catch {
    const stored = (await chrome.storage.local.get(PLAYLISTS_KEY))[PLAYLISTS_KEY] || []
    playlistMemo = { list: stored, at: Date.now() }
    return stored
  }
}

/*
 * Which of them already hold this video.
 *
 * Uncached, unlike everything else here, and both halves of that are deliberate.
 * It's per-video, so there is no one list to keep — and it's asked on a CLICK
 * rather than on a hover, which affords a round trip. Membership is also the
 * one answer that must not be stale: it is what the ticks say, and you may have
 * changed it in the app since.
 */
async function playlistsContaining(videoId) {
  const id = assertVideoId(videoId)
  const res = await api(`/api/playlists/containing/${id}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

/** Keep the cached count honest between opens, the way `remember` does. */
function nudgeCount(playlistId, delta) {
  if (!playlistMemo) return
  playlistMemo.list = playlistMemo.list.map((p) => (
    p.id === playlistId ? { ...p, item_count: Math.max(0, p.item_count + delta) } : p
  ))
  chrome.storage.local.set({ [PLAYLISTS_KEY]: playlistMemo.list })
}

/*
 * Add by id alone — the same bargain `saveWatchLater` strikes, and for the same
 * reason: the app resolves the title, channel and thumbnail on its side rather
 * than have a content script scrape them out of markup that changes.
 *
 * `saved: false` is a video the app couldn't resolve (private, deleted,
 * region-blocked). That's a failure to whoever clicked, whatever the status
 * code was, which is why the caller checks it rather than just `ok`.
 */
async function addToPlaylist(playlistId, videoId) {
  const pid = assertPlaylistId(playlistId)
  const vid = assertVideoId(videoId)
  const res = await api(`/api/playlists/${pid}/items/by-id/${vid}`, {
    method: 'POST',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  if (data.saved && !data.already) nudgeCount(playlistId, 1)
  return data
}

/*
 * A new playlist, made from the menu.
 *
 * It lands in the cached list immediately rather than waiting for the next
 * refresh: the caller's very next move is to put a video in it, and a menu that
 * forgets the playlist you just made a second later reads as a failed save.
 */
async function createPlaylist(name) {
  const res = await api('/api/playlists', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  if (playlistMemo) {
    // Newest first, which is the order `GET /api/playlists` serves.
    playlistMemo.list = [
      { id: data.id, name: data.name, item_count: 0 }, ...playlistMemo.list,
    ]
    chrome.storage.local.set({ [PLAYLISTS_KEY]: playlistMemo.list })
  }
  return data
}

async function removeFromPlaylist(playlistId, videoId) {
  const pid = assertPlaylistId(playlistId)
  const vid = assertVideoId(videoId)
  const res = await api(`/api/playlists/${pid}/items/${vid}`, {
    method: 'DELETE',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  nudgeCount(playlistId, -1)
  return { removed: true }
}

/*
 * Which channels the app holds, so the pill on a YouTube channel page can say
 * "in YT Feed" without a round trip. Same two-layer cache as the Watch Later
 * list above, and the same reasoning: the list itself is the cache, because
 * anything else would be blind to what you did in the app.
 */
const CHANNELS_KEY = 'channelIds'
let channelMemo = null // { ids: string[], at: number }

async function channelIds(force = false) {
  if (!force && channelMemo && Date.now() - channelMemo.at < FRESH_MS) return channelMemo.ids
  try {
    const res = await api('/api/channels')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const ids = (await res.json()).map((c) => c.youtube_id)
    channelMemo = { ids, at: Date.now() }
    await chrome.storage.local.set({ [CHANNELS_KEY]: ids })
    return ids
  } catch {
    const stored = (await chrome.storage.local.get(CHANNELS_KEY))[CHANNELS_KEY] || []
    channelMemo = { ids: stored, at: Date.now() }
    return stored
  }
}

async function addChannel(url) {
  const res = await api('/api/channels/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // The app resolves the URL itself — handle, id or vanity, it takes any of
    // them, which is why this hands over the page's address rather than trying
    // to work out which kind of channel reference it's looking at.
    body: JSON.stringify({ query: url }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  const ids = await channelIds()
  if (!ids.includes(data.youtube_id)) {
    channelMemo = { ids: [...ids, data.youtube_id], at: channelMemo?.at ?? Date.now() }
    await chrome.storage.local.set({ [CHANNELS_KEY]: channelMemo.ids })
  }
  return data
}

/*
 * Whether the app wants to hear about what you watch on youtube.com.
 *
 * The switch is on the app's own Settings page rather than in an options page
 * here, because what it governs is what gets written to the app's database —
 * and the app is where you'd go to look for it. This is the copy the sampler
 * reads, cached like the two lists above so the decision costs nothing per tick.
 *
 * An unreachable app answers `true`: a report sent while it's down fails
 * harmlessly, whereas defaulting to `false` would quietly disable the feature
 * for a minute every time the app restarted.
 */
const SYNC_KEY = 'historySync'
let syncMemo = null // { on: boolean, at: number }

async function historySync(force = false) {
  if (!force && syncMemo && Date.now() - syncMemo.at < FRESH_MS) return syncMemo.on
  try {
    const res = await api('/api/settings')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const on = (await res.json()).values?.youtube_history_sync !== false
    syncMemo = { on, at: Date.now() }
    await chrome.storage.local.set({ [SYNC_KEY]: on })
    return on
  } catch {
    const stored = (await chrome.storage.local.get(SYNC_KEY))[SYNC_KEY]
    const on = stored !== false
    syncMemo = { on, at: Date.now() }
    return on
  }
}

/*
 * How far a video on youtube.com has got, handed to the app's own watch history.
 *
 * Nothing but the id and the play head goes over: the app resolves the title,
 * channel and thumbnail itself, by the same lookup its watch page uses. That's
 * the same bargain `saveWatchLater` strikes, and here there's a second reason —
 * YouTube's watch page gives a content script no dependable channel id (the one
 * place it exists is a Polymer property, which an isolated world can't read).
 *
 * Best-effort by design: the app being closed loses a progress ping, and the
 * next one ten seconds later carries a position that supersedes it anyway.
 */
async function reportProgress(videoId, position, duration) {
  const id = assertVideoId(videoId)
  const res = await api(`/api/history/by-id/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ position_seconds: position, duration_seconds: duration }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

/*
 * A playlist `playlist-import.js` read off youtube.com, handed to the app.
 *
 * The whole list travels in the body, which is what makes this work at all: the
 * app needs no YouTube token to receive it, so it reaches Watch Later, private
 * playlists and playlists you follow but didn't make — none of which the Data
 * API will serve — and it works for a household member with no Google account
 * connected at all.
 *
 * Whose playlist it becomes is decided by the API key this request carries, the
 * same as everything else here.
 */
async function importPlaylist({ youtube_id, name, videos }) {
  const res = await api('/api/playlists/import-external', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ youtube_id, name, videos }),
  })
  if (!res.ok) {
    // The app's own message is more use than the status code — it's the one
    // that says "sign in first" or "nothing to import".
    const detail = await res.json().then((b) => b.detail).catch(() => null)
    throw new Error(detail || `HTTP ${res.status}`)
  }
  return await res.json()
}

/* ── Opening YouTube video links in YT Feed ─────────────────────────────────
 *
 * Catches top-level navigations to YouTube videos (watch, Shorts, live,
 * youtu.be) from any website and opens them in the Mac app first, falling back
 * to the web app when the Mac app is closed, and leaving YouTube untouched when
 * neither is running or when interception is paused.
 *
 * Channel pages, playlists, embeds, search and homepage are deliberately left
 * on YouTube: YT Feed does not replace channel pages yet.
 */

function parseTimestamp(raw) {
  if (!raw) return 0
  const m = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/.exec(raw)
  if (!m) return 0
  const seconds = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 999_999) : 0
}

/** Parse a YouTube VIDEO link (watch, Shorts, live, youtu.be), or null for
 *  anything else (channel pages, playlists, embeds, other sites). */
function parseVideoUrl(raw) {
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.hostname.toLowerCase()
  const parts = url.pathname.split('/').filter(Boolean)
  let id = null
  if (host === 'youtu.be' && parts.length === 1) {
    id = parts[0]
  } else if (YOUTUBE_VIDEO_HOSTS.has(host)) {
    if (parts.length === 1 && parts[0] === 'watch') id = url.searchParams.get('v')
    else if (parts.length === 2 && (parts[0] === 'shorts' || parts[0] === 'live')) id = parts[1]
  }
  if (!id || !VIDEO_ID_RE.test(id)) return null
  const t = parseTimestamp(url.searchParams.get('t') || url.searchParams.get('start') || '')
  return { id, t, bypass: url.hash === BROWSER_HASH }
}

function queryForSeconds(t) {
  const n = Math.floor(Number(t) || 0)
  return n > 0 ? `?t=${Math.min(n, 999_999)}` : ''
}

/** Ask the Mac app (or web app fallback) to open a video.
 *
 *  Against the running Mac app, tries POST /api/desktop/open first (no Chrome
 *  protocol prompt, works from any origin and in dev builds), falling back to
 *  the ytfeed:// scheme for older Mac app builds that don't serve it yet.
 */
async function openVideo(id, t = 0) {
  if (!VIDEO_ID_RE.test(id || '')) throw new Error('Invalid video id')
  const seconds = Math.max(0, Math.min(Math.floor(Number(t) || 0), 999_999))
  const query = queryForSeconds(seconds)
  targetMemo = null
  const tgt = await target()
  if (!tgt.reachable) {
    return { opened: false, reachable: false, method: 'none', origin: tgt.origin, desktop: false }
  }
  if (tgt.desktop) {
    try {
      const res = await fetch(`${tgt.origin}/api/desktop/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ video_id: id, t: seconds }),
        signal: AbortSignal.timeout(2000),
      })
      if (res.ok) {
        return { opened: true, reachable: true, method: 'api', origin: tgt.origin, desktop: true }
      }
    } catch { /* fall through to ytfeed:// scheme */ }
    return {
      opened: false,
      reachable: true,
      method: 'scheme',
      url: `ytfeed://watch/${id}${query}`,
      origin: tgt.origin,
      desktop: true,
    }
  }
  return {
    opened: false,
    reachable: true,
    method: 'tab',
    url: `${tgt.origin}/watch/${id}${query}`,
    origin: tgt.origin,
    desktop: false,
  }
}

// Per-tab video IDs explicitly allowed to stay on YouTube (opened via
// #ytfeed-web from YT Feed, or Option-clicked on YouTube). Stored in
// chrome.storage.session when available so a service-worker restart between
// navigation and YouTube's replaceState doesn't lose the bypass.
const BYPASS_SESSION_KEY = 'bypassTabVideos'
const bypassMemory = new Map() // tabId -> videoId

async function readBypassMap() {
  if (chrome.storage?.session?.get) {
    const stored = (await chrome.storage.session.get(BYPASS_SESSION_KEY))[BYPASS_SESSION_KEY]
    if (stored && typeof stored === 'object') return stored
  }
  return Object.fromEntries(bypassMemory)
}

async function setBypass(tabId, videoId) {
  if (tabId == null) return
  if (videoId) bypassMemory.set(tabId, videoId)
  else bypassMemory.delete(tabId)
  if (chrome.storage?.session?.set) {
    const map = await readBypassMap()
    if (videoId) map[String(tabId)] = videoId
    else delete map[String(tabId)]
    await chrome.storage.session.set({ [BYPASS_SESSION_KEY]: map })
  }
}

async function getBypass(tabId) {
  if (tabId == null) return null
  if (bypassMemory.has(tabId)) return bypassMemory.get(tabId)
  const map = await readBypassMap()
  return map[String(tabId)] || null
}

// Synchronous dedupe so a youtu.be -> youtube.com redirect or overlapping
// navigation events in one tab never open two tabs in the Mac app.
const DEDUPE_MS = 3000
const recentHandoffs = new Map() // `${tabId}:${videoId}` -> timestamp

function claimHandoff(tabId, videoId) {
  const now = Date.now()
  for (const [k, at] of recentHandoffs) {
    if (now - at > DEDUPE_MS) recentHandoffs.delete(k)
  }
  const key = `${tabId}:${videoId}`
  if (recentHandoffs.has(key)) return false
  recentHandoffs.set(key, now)
  return true
}

function isFreshTabUrl(url) {
  return !url || url === 'about:blank' || url.startsWith('chrome://newtab') || url.startsWith('edge://newtab')
}

async function cleanupInterceptedTab(tabId, tab, previousUrl, fromHistory) {
  if (!chrome.tabs) return
  try {
    if (!fromHistory && isFreshTabUrl(previousUrl)) {
      const peers = tab?.windowId != null && chrome.tabs.query
        ? await chrome.tabs.query({ windowId: tab.windowId })
        : null
      if (!peers || peers.length > 1) {
        await chrome.tabs.remove(tabId)
      } else {
        await chrome.tabs.update(tabId, { url: 'chrome://newtab/' })
      }
      return
    }
    const prevVideo = parseVideoUrl(previousUrl)
    if (prevVideo) recentHandoffs.set(`${tabId}:${prevVideo.id}`, Date.now())
    if (fromHistory) {
      if (chrome.tabs.goBack) await chrome.tabs.goBack(tabId)
      return
    }
    const current = chrome.tabs.get ? await chrome.tabs.get(tabId) : null
    if (current?.url && current.url !== previousUrl && chrome.tabs.goBack) {
      await chrome.tabs.goBack(tabId)
    } else if (previousUrl && chrome.tabs.update) {
      await chrome.tabs.update(tabId, { url: previousUrl })
    }
  } catch { /* tab may have already been closed by the user */ }
}

// Short-lived record of videos handed off to the Mac app per tab, so if a
// YouTube tab is still loading behind the Mac app (e.g. during ytfeed://
// scheme fallback), open-in-app.js immediately pauses its autoplay.
const HANDED_OFF_SESSION_KEY = 'handedOffTabVideos'
const HANDED_OFF_TTL_MS = 15_000
const handedOffMemory = new Map() // tabId -> { id, at }

async function setHandedOff(tabId, videoId) {
  if (tabId == null) return
  const entry = videoId ? { id: videoId, at: Date.now() } : null
  if (entry) handedOffMemory.set(tabId, entry)
  else handedOffMemory.delete(tabId)
  if (chrome.storage?.session?.get && chrome.storage?.session?.set) {
    const map = (await chrome.storage.session.get(HANDED_OFF_SESSION_KEY))[HANDED_OFF_SESSION_KEY] || {}
    if (entry) map[String(tabId)] = entry
    else delete map[String(tabId)]
    await chrome.storage.session.set({ [HANDED_OFF_SESSION_KEY]: map })
  }
}

async function consumeHandedOff(tabId, videoId) {
  if (tabId == null || !videoId) return false
  let entry = handedOffMemory.get(tabId)
  if (!entry && chrome.storage?.session?.get) {
    const map = (await chrome.storage.session.get(HANDED_OFF_SESSION_KEY))[HANDED_OFF_SESSION_KEY] || {}
    entry = map[String(tabId)]
  }
  if (!entry || entry.id !== videoId || Date.now() - entry.at > HANDED_OFF_TTL_MS) return false
  await setHandedOff(tabId, null)
  return true
}

function tellTabToPause(tabId, videoId) {
  if (!chrome.tabs?.sendMessage) return
  try {
    const maybe = chrome.tabs.sendMessage(tabId, { type: 'pause-video', videoId })
    if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {})
  } catch { /* tab may not have a content script yet */ }
}

async function handleNavigation(details, { fromHistory = false } = {}) {
  if (!details || details.frameId !== 0 || details.tabId < 0) return
  const { tabId, url } = details
  const parsed = parseVideoUrl(url)
  if (!parsed) {
    // Navigated to a non-video page (home, channel, playlist, other site).
    await setBypass(tabId, null)
    return
  }
  if (parsed.bypass) {
    await setBypass(tabId, parsed.id)
    return
  }
  const allowedId = await getBypass(tabId)
  if (allowedId === parsed.id) return

  const { interceptVideos } = await config()
  if (!interceptVideos) return
  if (!claimHandoff(tabId, parsed.id)) return

  let tab = null
  try {
    if (chrome.tabs?.get) tab = await chrome.tabs.get(tabId)
  } catch { /* ignore */ }
  const previousUrl = tab?.url || ''

  const result = await openVideo(parsed.id, parsed.t)
  if (!result.reachable) return

  if (result.method === 'api') {
    tellTabToPause(tabId, parsed.id)
    await cleanupInterceptedTab(tabId, tab, previousUrl, fromHistory)
  } else if (result.method === 'scheme' && chrome.tabs?.update) {
    await setHandedOff(tabId, parsed.id)
    tellTabToPause(tabId, parsed.id)
    try {
      await chrome.tabs.update(tabId, { url: result.url })
    } catch { /* tab closed */ }
    // On YouTube SPA navigations, step back off /watch immediately so YouTube
    // stops the video instead of playing audio behind the Mac app.
    if (fromHistory && chrome.tabs?.goBack) {
      try {
        await chrome.tabs.goBack(tabId)
      } catch { /* ignore */ }
    }
  } else if (result.method === 'tab' && chrome.tabs?.update) {
    try {
      await chrome.tabs.update(tabId, { url: result.url })
    } catch { /* tab closed */ }
  }
}

const YOUTUBE_NAV_FILTER = {
  url: [
    { hostEquals: 'youtube.com' },
    { hostSuffix: '.youtube.com' },
    { hostEquals: 'youtu.be' },
  ],
}

/* ── YouTube Home feed sync ─────────────────────────────────────────────────
 *
 * Reads the signed-in user's personalized YouTube homepage recommendations
 * directly from https://www.youtube.com/ (carrying browser cookies via the
 * extension's host permission) and hands the ordered list — video IDs plus
 * lightweight fallback metadata — to YT Feed, which enriches the batch with
 * exact stats, publish dates, avatars and localized titles.
 */
const HOME_SYNC_ALARM = 'yt-home-auto-sync'
const HOME_POLL_ALARM = 'yt-home-poll'
const HOME_LAST_SYNC_KEY = 'youtubeHomeLastSyncAt'
const HOME_VISIT_COOLDOWN_MS = 2 * 60 * 1000
const HOME_EXTRA_PAGES = 5
const HOME_MAX_VIDEOS = 150
const HOME_DNR_RULE_ID = 9001
const STATS_DNR_RULE_ID = 9002
const LIKE_DNR_RULE_ID = 9003
const LIKES_EXTRA_PAGES = 2
const LIKES_MAX_VIDEOS = 200

const HOME_SKIP_KEYS = new Set([
  'adSlotRenderer',
  'inFeedAdLayoutRenderer',
  'promotedSparklesWebRenderer',
  'promotedSparklesTextSearchRenderer',
  'displayAdRenderer',
  'brandVideoShelfRenderer',
  'brandVideoSingletonRenderer',
  'promotedVideoRenderer',
  'compactPromotedVideoRenderer',
  'statementBannerRenderer',
  'feedNudgeRenderer',
  'radioRenderer',
  'playlistRenderer',
  'channelRenderer',
  'movieRenderer',
])

/** Brace-matched JSON extraction for inline YouTube page payloads. */
function extractJson(html, name) {
  let at = -1
  if (name === 'ytInitialData' || name === 'ytInitialPlayerResponse') {
    for (const marker of [`var ${name} =`, `window["${name}"] =`, `${name} =`]) {
      at = html.indexOf(marker)
      if (at >= 0) break
    }
  }
  if (at < 0) at = html.indexOf(name)
  if (at < 0) return null
  const start = html.indexOf('{', at)
  if (start < 0) return null

  let depth = 0
  let inStr = false
  let escaped = false
  for (let i = start; i < html.length; i++) {
    const c = html[i]
    if (escaped) { escaped = false; continue }
    if (c === '\\') { escaped = true; continue }
    if (c === '"') { inStr = !inStr; continue }
    if (inStr) continue
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1))
      } catch {
        return null
      }
    }
  }
  return null
}

function deepFind(node, key, d = 0) {
  if (!node || typeof node !== 'object' || d > 25) return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = deepFind(child, key, d + 1)
      if (found) return found
    }
    return null
  }
  if (node[key]) return node[key]
  for (const k of Object.keys(node)) {
    const found = deepFind(node[k], key, d + 1)
    if (found) return found
  }
  return null
}

function ytText(n) {
  if (!n) return ''
  if (typeof n === 'string') return n
  if (typeof n.simpleText === 'string') return n.simpleText
  if (typeof n.content === 'string') return n.content
  if (Array.isArray(n.runs)) return n.runs.map((r) => r?.text || '').join('')
  return ''
}

function parseClockSeconds(label) {
  if (!label) return 0
  const m = String(label).trim().match(/^\d+(?::\d{1,2}){1,2}$/)
  if (!m) return 0
  const parts = m[0].split(':').map((p) => parseInt(p, 10))
  if (parts.some(Number.isNaN)) return 0
  return parts.reduce((acc, p) => acc * 60 + p, 0)
}

function pickLastUrl(list) {
  if (!Array.isArray(list) || !list.length) return ''
  const last = list[list.length - 1]
  return typeof last?.url === 'string' ? last.url : ''
}

function homeBylineFromLockup(meta) {
  const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows ?? []
  for (const row of rows) {
    for (const part of row?.metadataParts ?? []) {
      const browse = deepFind(part, 'browseEndpoint')
      if (browse?.browseId?.startsWith('UC')) {
        return { id: browse.browseId, name: ytText(part.text) }
      }
    }
  }
  const browse = deepFind(meta?.image, 'browseEndpoint')
  const label = deepFind(meta?.image, 'a11yLabel') ?? ''
  const fallbackName = String(label).replace(/^Go to channel\s*/i, '').trim()
  const firstRowText = ytText(rows[0]?.metadataParts?.[0]?.text)
  return {
    id: browse?.browseId?.startsWith('UC') ? browse.browseId : '',
    name: fallbackName || firstRowText || '',
  }
}

function fromHomeVideoRenderer(r) {
  const id = r?.videoId
  if (!VIDEO_ID_RE.test(id || '')) return null
  const bylineRun =
    r.ownerText?.runs?.[0] ||
    r.longBylineText?.runs?.[0] ||
    r.shortBylineText?.runs?.[0]
  const chanThumb = pickLastUrl(
    r.channelThumbnailSupportedRenderers?.channelThumbnailWithLinkRenderer?.thumbnail?.thumbnails ||
    r.avatar?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image?.sources
  )
  return {
    youtube_id: id,
    title: ytText(r.title),
    channel_id: bylineRun?.navigationEndpoint?.browseEndpoint?.browseId || '',
    channel_name: bylineRun?.text || '',
    channel_thumbnail: chanThumb,
    thumbnail_url: pickLastUrl(r.thumbnail?.thumbnails),
    duration_seconds: parseClockSeconds(ytText(r.lengthText)),
    is_short: false,
  }
}

function fromHomeLockup(l) {
  if (l?.contentType && l.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null
  const id = l?.contentId
  if (!VIDEO_ID_RE.test(id || '')) return null
  const meta = l.metadata?.lockupMetadataViewModel ?? {}
  const badge = deepFind(l.contentImage?.thumbnailViewModel?.overlays, 'thumbnailBadgeViewModel')
  const who = homeBylineFromLockup(meta)
  const avatarSources =
    deepFind(meta.image, 'avatarViewModel')?.image?.sources ||
    deepFind(meta.image, 'thumbnails') ||
    []
  return {
    youtube_id: id,
    title: ytText(meta.title),
    channel_id: who.id,
    channel_name: who.name,
    channel_thumbnail: pickLastUrl(avatarSources),
    thumbnail_url: pickLastUrl(l.contentImage?.thumbnailViewModel?.image?.sources),
    duration_seconds: parseClockSeconds(badge?.text),
    is_short: false,
  }
}

function fromShortsLockup(s) {
  let id = s?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId || ''
  if (!VIDEO_ID_RE.test(id)) {
    const m = String(s?.entityId || '').match(/([A-Za-z0-9_-]{11})$/)
    id = m ? m[1] : ''
  }
  if (!VIDEO_ID_RE.test(id)) return null
  return {
    youtube_id: id,
    title: ytText(s.overlayMetadata?.primaryText),
    channel_id: '',
    channel_name: '',
    channel_thumbnail: '',
    thumbnail_url: pickLastUrl(
      s.thumbnail?.sources || s.thumbnailViewModel?.image?.sources
    ),
    duration_seconds: 0,
    is_short: true,
  }
}

function fromReelItem(r) {
  const id = r?.videoId
  if (!VIDEO_ID_RE.test(id || '')) return null
  return {
    youtube_id: id,
    title: ytText(r.headline),
    channel_id: '',
    channel_name: '',
    channel_thumbnail: '',
    thumbnail_url: pickLastUrl(r.thumbnail?.thumbnails),
    duration_seconds: 0,
    is_short: true,
  }
}

/** Walk a YouTube Home payload in document order, skipping ads and non-videos. */
function readHomeVideos(node, out = [], d = 0) {
  if (!node || typeof node !== 'object' || d > 40) return out
  if (Array.isArray(node)) {
    for (const child of node) readHomeVideos(child, out, d + 1)
    return out
  }
  for (const skip of HOME_SKIP_KEYS) {
    if (skip in node) return out
  }
  if (node.videoRenderer) {
    const v = fromHomeVideoRenderer(node.videoRenderer)
    if (v) out.push(v)
    return out
  }
  if (node.gridVideoRenderer) {
    const v = fromHomeVideoRenderer(node.gridVideoRenderer)
    if (v) out.push(v)
    return out
  }
  if (node.lockupViewModel) {
    const v = fromHomeLockup(node.lockupViewModel)
    if (v) out.push(v)
    return out
  }
  if (node.shortsLockupViewModel) {
    const v = fromShortsLockup(node.shortsLockupViewModel)
    if (v) out.push(v)
    return out
  }
  if (node.reelItemRenderer) {
    const v = fromReelItem(node.reelItemRenderer)
    if (v) out.push(v)
    return out
  }
  for (const k of Object.keys(node)) {
    if (HOME_SKIP_KEYS.has(k)) continue
    readHomeVideos(node[k], out, d + 1)
  }
  return out
}

function tokenFromContinuationNode(item) {
  if (!item || typeof item !== 'object') return null
  const renderer = item.continuationItemRenderer || item.continuationItemViewModel
  if (!renderer) return null
  const cmd = deepFind(renderer, 'continuationCommand')
  return cmd?.token || null
}

function findContinuationInItems(node, d = 0) {
  if (!node || typeof node !== 'object' || d > 40) return null
  if (Array.isArray(node)) {
    for (let i = node.length - 1; i >= 0; i--) {
      const direct = tokenFromContinuationNode(node[i])
      if (direct) return direct
    }
    for (let i = node.length - 1; i >= 0; i--) {
      const found = findContinuationInItems(node[i], d + 1)
      if (found) return found
    }
    return null
  }
  const gridContents = node.richGridRenderer?.contents
  if (Array.isArray(gridContents)) {
    for (let i = gridContents.length - 1; i >= 0; i--) {
      const direct = tokenFromContinuationNode(gridContents[i])
      if (direct) return direct
    }
  }
  const contItems = node.appendContinuationItemsAction?.continuationItems
  if (Array.isArray(contItems)) {
    for (let i = contItems.length - 1; i >= 0; i--) {
      const direct = tokenFromContinuationNode(contItems[i])
      if (direct) return direct
    }
  }
  const direct = tokenFromContinuationNode(node)
  if (direct) return direct
  for (const k of Object.keys(node)) {
    const found = findContinuationInItems(node[k], d + 1)
    if (found) return found
  }
  return null
}

function findContinuation(node, d = 0) {
  if (d === 0) {
    const preferred = findContinuationInItems(node)
    if (preferred) return preferred
  }
  if (!node || typeof node !== 'object' || d > 40) return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findContinuation(child, d + 1)
      if (found) return found
    }
    return null
  }
  if (node.continuationCommand?.token) return node.continuationCommand.token
  for (const k of Object.keys(node)) {
    const found = findContinuation(node[k], d + 1)
    if (found) return found
  }
  return null
}

function extractInnertube(html) {
  const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1]
  const version = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1]
  const visitorData = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] || ''
  const sessionIndex = html.match(/"SESSION_INDEX":"([^"]+)"/)?.[1] || '0'
  const delegatedSessionId = html.match(/"DELEGATED_SESSION_ID":"([^"]+)"/)?.[1] || ''
  if (!key) return null
  const context = extractJson(html, 'INNERTUBE_CONTEXT')
  if (context?.client) {
    return {
      key,
      context,
      clientVersion: context.client.clientVersion || version || '',
      visitorData: context.client.visitorData || visitorData,
      sessionIndex,
      delegatedSessionId,
    }
  }
  if (!version) return null
  return {
    key,
    context: { client: { clientName: 'WEB', clientVersion: version } },
    clientVersion: version,
    visitorData,
    sessionIndex,
    delegatedSessionId,
  }
}

async function sha1Hex(text) {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-1', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Compute YouTube's `SAPISIDHASH` Authorization header locally from Chrome's
 * youtube.com session cookies so signed-in `youtubei/v1/browse` continuations
 * are accepted by YouTube. Cookies never leave Chrome.
 */
async function buildYouTubeAuthHeader() {
  if (!chrome.cookies?.get || !crypto?.subtle?.digest) return ''
  try {
    const origin = 'https://www.youtube.com'
    const [sapisid, p1, p3] = await Promise.all([
      chrome.cookies.get({ url: origin, name: 'SAPISID' }),
      chrome.cookies.get({ url: origin, name: '__Secure-1PAPISID' }),
      chrome.cookies.get({ url: origin, name: '__Secure-3PAPISID' }),
    ])
    const ts = Math.floor(Date.now() / 1000)
    const parts = []
    const mainVal = sapisid?.value || p3?.value || ''
    if (mainVal) {
      parts.push(`SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${mainVal} ${origin}`)}`)
    }
    if (p1?.value) {
      parts.push(`SAPISID1PHASH ${ts}_${await sha1Hex(`${ts} ${p1.value} ${origin}`)}`)
    }
    if (p3?.value) {
      parts.push(`SAPISID3PHASH ${ts}_${await sha1Hex(`${ts} ${p3.value} ${origin}`)}`)
    }
    return parts.join(' ')
  } catch {
    return ''
  }
}

/**
 * YouTube's `youtubei/v1/browse` rejects `Origin: chrome-extension://...` with
 * HTTP 403, so continuations from a service worker need `Origin` and `Referer`
 * rewritten to `https://www.youtube.com`. Scoped strictly to requests initiated
 * by this extension's own worker.
 */
let dnrRuleQueue = Promise.resolve()

function ensureYouTubeOriginRule() {
  if (!chrome.declarativeNetRequest?.updateSessionRules || !chrome.runtime?.id) {
    return Promise.resolve()
  }
  const run = async () => {
    try {
      const headers = [
        { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
        { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
      ]
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [HOME_DNR_RULE_ID, STATS_DNR_RULE_ID, LIKE_DNR_RULE_ID],
        addRules: [
          {
            id: HOME_DNR_RULE_ID,
            priority: 1,
            action: { type: 'modifyHeaders', requestHeaders: headers },
            condition: {
              urlFilter: 'https://www.youtube.com/youtubei/v1/browse*',
              initiatorDomains: [chrome.runtime.id],
              resourceTypes: ['xmlhttprequest'],
            },
          },
          {
            id: STATS_DNR_RULE_ID,
            priority: 1,
            action: { type: 'modifyHeaders', requestHeaders: headers },
            condition: {
              urlFilter: 'https://www.youtube.com/api/stats/*',
              initiatorDomains: [chrome.runtime.id],
              resourceTypes: ['xmlhttprequest'],
            },
          },
          {
            id: LIKE_DNR_RULE_ID,
            priority: 1,
            action: { type: 'modifyHeaders', requestHeaders: headers },
            condition: {
              urlFilter: 'https://www.youtube.com/youtubei/v1/like/*',
              initiatorDomains: [chrome.runtime.id],
              resourceTypes: ['xmlhttprequest'],
            },
          },
        ],
      })
    } catch { /* ignore in test stubs */ }
  }
  const next = dnrRuleQueue.then(run, run)
  dnrRuleQueue = next.catch(() => {})
  return next
}

async function fetchYouTubeHomeFeed() {
  await ensureYouTubeOriginRule()

  const res = await fetch('https://www.youtube.com/', { credentials: 'include' })
  if (!res.ok) throw new Error(`YouTube returned HTTP ${res.status}`)
  const html = await res.text()

  if (/"LOGGED_IN"\s*:\s*false/.test(html)) {
    throw new Error('Sign in to YouTube in Chrome to sync YouTube Home.')
  }

  const data = extractJson(html, 'ytInitialData')
  if (!data) throw new Error('Could not read YouTube Home page data.')

  const videos = readHomeVideos(data.contents || data)
  const seen = new Set(videos.map((v) => v.youtube_id))
  const tube = extractInnertube(html)
  let token = findContinuation(data.contents || data)
  const authHeader = token ? await buildYouTubeAuthHeader() : ''
  const debug = {
    initial: seen.size,
    had_token: Boolean(token),
    has_auth: Boolean(authHeader),
    pages: 1,
    last_status: null,
  }

  for (let page = 0; page < HOME_EXTRA_PAGES && token && tube && seen.size < HOME_MAX_VIDEOS; page++) {
    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-Origin': 'https://www.youtube.com',
        'X-YouTube-Client-Name': '1',
        'X-Goog-AuthUser': tube.sessionIndex || '0',
      }
      if (authHeader) headers.Authorization = authHeader
      if (tube.clientVersion) headers['X-YouTube-Client-Version'] = tube.clientVersion
      if (tube.visitorData) headers['X-Goog-Visitor-Id'] = tube.visitorData
      if (tube.delegatedSessionId) headers['X-Goog-PageId'] = tube.delegatedSessionId

      const next = await fetch(`https://www.youtube.com/youtubei/v1/browse?key=${tube.key}`, {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ context: tube.context, continuation: token }),
      })
      debug.last_status = next.status
      if (!next.ok) break
      const blob = await next.json()
      const root = blob.onResponseReceivedActions || blob.continuationContents || blob
      const more = readHomeVideos(root)
      if (!more.length) break
      let addedAny = false
      for (const v of more) {
        if (seen.has(v.youtube_id)) continue
        seen.add(v.youtube_id)
        videos.push(v)
        addedAny = true
        if (seen.size >= HOME_MAX_VIDEOS) break
      }
      debug.pages++
      if (!addedAny) break
      token = findContinuation(root)
    } catch {
      break
    }
  }

  const unique = []
  const outSeen = new Set()
  for (const v of videos) {
    if (outSeen.has(v.youtube_id)) continue
    outSeen.add(v.youtube_id)
    unique.push(v)
    if (unique.length >= HOME_MAX_VIDEOS) break
  }
  if (!unique.length) {
    throw new Error('No videos found on YouTube Home.')
  }
  return { videos: unique, debug }
}

async function reachableHomeDestinations() {
  const cfg = await config()
  const candidates = [...new Set([MAC_APP_ORIGIN, DEV_MAC_APP_ORIGIN, cfg.origin])]
  const checks = await Promise.all(candidates.map(async (candidate) => {
    const seen = await probe(candidate)
    if (!seen) return null
    const isFixedDesktopPort = candidate === MAC_APP_ORIGIN || candidate === DEV_MAC_APP_ORIGIN
    if (isFixedDesktopPort && candidate !== cfg.origin && !seen.desktop) return null
    return {
      origin: candidate,
      apiKey: candidate === cfg.origin ? cfg.apiKey : '',
      desktop: seen.desktop,
    }
  }))
  return checks.filter(Boolean)
}

async function resolveExplicitHomeDestination(explicitOrigin) {
  if (typeof explicitOrigin !== 'string' || !explicitOrigin) return null
  const cfg = await config()
  let origin
  try {
    const u = new URL(explicitOrigin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    origin = u.origin
    const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
    if (!isLocal && origin !== cfg.origin) return null
  } catch {
    return null
  }
  const seen = await probe(origin)
  if (!seen) return null
  return {
    origin,
    apiKey: origin === cfg.origin ? cfg.apiKey : '',
    desktop: seen.desktop,
  }
}

async function postHomeToDestination(dest, videos, debug) {
  const headers = { 'Content-Type': 'application/json' }
  if (dest.apiKey) headers.Authorization = `Bearer ${dest.apiKey}`
  const res = await fetch(`${dest.origin}/api/youtube-home`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ videos, debug }),
  })
  if (res.status === 404) return { unsupported: true }
  if (!res.ok) {
    let detail = null
    try {
      const body = await res.json()
      detail = body?.detail || null
    } catch { /* ignore */ }
    throw new Error(detail || `HTTP ${res.status}`)
  }
  return await res.json()
}

async function reportHomeErrorToDestinations(destinations, message) {
  const clean = String(message || '').replace(/^Error:\s*/i, '').trim()
  if (!clean) return
  await Promise.all(destinations.map(async (dest) => {
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (dest.apiKey) headers.Authorization = `Bearer ${dest.apiKey}`
      await fetch(`${dest.origin}/api/youtube-home/sync-error`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ error: clean }),
      })
    } catch { /* older build or closed */ }
  }))
}

let homeSyncInFlight = null

async function syncYouTubeHome({ targetOrigin = null, quiet = false } = {}) {
  if (homeSyncInFlight) return await homeSyncInFlight
  const run = (async () => {
    const explicit = targetOrigin ? await resolveExplicitHomeDestination(targetOrigin) : null
    const destinations = targetOrigin ? (explicit ? [explicit] : []) : await reachableHomeDestinations()
    if (!destinations.length) {
      if (quiet) return { skipped: true }
      throw new Error('YT Feed is not running.')
    }

    const { videos, debug } = await fetchYouTubeHomeFeed()
    const results = await Promise.all(destinations.map(async (dest) => {
      try {
        const data = await postHomeToDestination(dest, videos, debug)
        return { ok: !data.unsupported, data, unsupported: Boolean(data.unsupported) }
      } catch (err) {
        return { ok: false, error: err }
      }
    }))

    const succeeded = results.find((r) => r.ok)
    if (!succeeded) {
      const firstErr = results.find((r) => r.error)?.error
      if (firstErr) throw firstErr
      if (quiet) return { skipped: true }
      throw new Error('YT Feed does not support YouTube Home yet — restart or update the app.')
    }

    await chrome.storage.local.set({ [HOME_LAST_SYNC_KEY]: Date.now() })
    return succeeded.data
  })()

  homeSyncInFlight = run
  try {
    return await run
  } finally {
    if (homeSyncInFlight === run) homeSyncInFlight = null
  }
}

async function checkPendingHomeRefresh() {
  try {
    const destinations = await reachableHomeDestinations()
    if (!destinations.length) return
    const pendingDests = (await Promise.all(destinations.map(async (dest) => {
      try {
        const headers = dest.apiKey ? { Authorization: `Bearer ${dest.apiKey}` } : {}
        const res = await fetch(`${dest.origin}/api/youtube-home/refresh-status`, {
          headers,
          signal: AbortSignal.timeout(2000),
        })
        if (!res.ok) return null
        const status = await res.json()
        return status?.pending ? dest : null
      } catch {
        return null
      }
    }))).filter(Boolean)

    if (!pendingDests.length) return
    try {
      await syncYouTubeHome({ quiet: true })
    } catch (err) {
      await reportHomeErrorToDestinations(pendingDests, err?.message || err)
    }
  } catch { /* app closed or offline */ }
}

async function maybeSyncOnHomeVisit(details) {
  if (!details || details.frameId !== 0) return
  try {
    const u = new URL(details.url)
    if (u.hostname !== 'www.youtube.com' || u.pathname !== '/') return
  } catch {
    return
  }
  const stored = await chrome.storage.local.get(HOME_LAST_SYNC_KEY)
  const last = Number(stored[HOME_LAST_SYNC_KEY] || 0)
  if (Date.now() - last < HOME_VISIT_COOLDOWN_MS) return
  try {
    await syncYouTubeHome({ quiet: true })
  } catch { /* signed out or app closed */ }
}

async function ensureHomeAlarms() {
  if (!chrome.alarms?.create) return
  try {
    const existingSync = chrome.alarms.get ? await chrome.alarms.get(HOME_SYNC_ALARM) : null
    if (!existingSync) {
      chrome.alarms.create(HOME_SYNC_ALARM, { periodInMinutes: 15 })
    }
    const existingPoll = chrome.alarms.get ? await chrome.alarms.get(HOME_POLL_ALARM) : null
    if (!existingPoll) {
      try {
        chrome.alarms.create(HOME_POLL_ALARM, { periodInMinutes: 0.5 })
      } catch {
        chrome.alarms.create(HOME_POLL_ALARM, { periodInMinutes: 1 })
      }
    }
  } catch { /* ignore in test stubs */ }
}

async function quietSyncHome() {
  try {
    await syncYouTubeHome({ quiet: true })
  } catch { /* signed out or app closed */ }
}

/* ── Watch history writeback to YouTube ────────────────────────────────────
 *
 * Reports videos watched in YT Feed back to YouTube using the user's signed-in
 * Chrome session: fetches the watch page to obtain YouTube's signed
 * `videostatsPlaybackUrl` and `videostatsWatchtimeUrl`, then issues the
 * playback + watchtime pings first-party on `www.youtube.com`.
 */
const CPN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function randomCpn() {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += CPN_ALPHABET[bytes[i] & 63]
  return out
}

function buildYouTubeStatsUrl(baseUrl, params) {
  const u = new URL(baseUrl)
  // Stay first-party on www.youtube.com (matching YouTube's own web player and
  // our host permission) so Chrome attaches the signed-in session cookies.
  if (u.hostname === 's.youtube.com') u.hostname = 'www.youtube.com'
  for (const [k, v] of Object.entries(params)) {
    if (v !== '' && v != null) u.searchParams.set(k, String(v))
  }
  return u.toString()
}

async function pushWatchToYouTube({ youtube_id, position_seconds, duration_seconds, watched }) {
  if (!VIDEO_ID_RE.test(youtube_id || '')) throw new Error('Invalid video id')
  await ensureYouTubeOriginRule()

  const pageRes = await fetch(`https://www.youtube.com/watch?v=${youtube_id}`, {
    credentials: 'include',
  })
  if (!pageRes.ok) throw new Error(`YouTube watch page returned HTTP ${pageRes.status}`)
  const html = await pageRes.text()
  if (/"LOGGED_IN"\s*:\s*false/.test(html)) {
    throw new Error('Sign in to YouTube in Chrome to sync watch history.')
  }

  const player = extractJson(html, 'ytInitialPlayerResponse')
  const pt = player?.playbackTracking
  const playbackBase = pt?.videostatsPlaybackUrl?.baseUrl
  const watchtimeBase = pt?.videostatsWatchtimeUrl?.baseUrl
  if (!playbackBase || !watchtimeBase) {
    throw new Error('Could not read YouTube playback tracking URL.')
  }

  const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] || ''
  const len = Number(player?.videoDetails?.lengthSeconds || duration_seconds || 0)
  let pos = Math.max(1, Number(position_seconds) || 0)
  if (len > 0) pos = watched ? len : Math.min(pos, len)

  const seg = Math.min(pos, 15)
  const st = Math.max(0, pos - seg).toFixed(3)
  const et = pos.toFixed(3)
  const rt = (seg + 1.5).toFixed(3)
  const rtn = String(Math.ceil(seg + 2))
  const cpn = randomCpn()
  const common = {
    cpn,
    ver: '2',
    c: 'WEB',
    cver: clientVersion,
    volume: '100',
    muted: '0',
    len: len > 0 ? String(len) : '',
  }

  const playbackUrl = buildYouTubeStatsUrl(playbackBase, {
    ...common,
    cmt: st,
    rt: '0.500',
    lact: '500',
  })
  const r1 = await fetch(playbackUrl, { credentials: 'include' })
  if (!r1.ok && r1.status !== 204) throw new Error(`Playback ping failed (HTTP ${r1.status})`)

  const watchtimeUrl = buildYouTubeStatsUrl(watchtimeBase, {
    ...common,
    st,
    et,
    cmt: et,
    state: watched ? 'ended' : 'paused',
    final: '1',
    rt,
    rtn,
    lact: '1000',
    fs: '0',
  })
  const r2 = await fetch(watchtimeUrl, { credentials: 'include' })
  if (!r2.ok && r2.status !== 204) throw new Error(`Watchtime ping failed (HTTP ${r2.status})`)
  return { ok: true }
}

let writebackInFlight = null

async function flushYouTubeHistoryWriteback() {
  if (writebackInFlight) return await writebackInFlight
  const run = (async () => {
    const destinations = await reachableHomeDestinations()
    if (!destinations.length) return
    for (const dest of destinations) {
      try {
        const headers = dest.apiKey ? { Authorization: `Bearer ${dest.apiKey}` } : {}
        const res = await fetch(`${dest.origin}/api/history/youtube-writeback/pending`, {
          headers,
          signal: AbortSignal.timeout(2500),
        })
        if (!res.ok) continue
        const body = await res.json().catch(() => null)
        if (!body?.enabled || !Array.isArray(body.items) || !body.items.length) continue

        const acks = []
        for (const item of body.items.slice(0, 5)) {
          try {
            await pushWatchToYouTube(item)
            acks.push({
              youtube_id: item.youtube_id,
              position_seconds: item.position_seconds,
              ok: true,
            })
          } catch (err) {
            acks.push({
              youtube_id: item.youtube_id,
              position_seconds: item.position_seconds,
              ok: false,
              error: String(err?.message || err),
            })
            // Stop this cycle if the user isn't signed in to YouTube.
            if (/sign in/i.test(String(err?.message || err))) break
          }
        }
        if (acks.length) {
          const postHeaders = { 'Content-Type': 'application/json', ...headers }
          await fetch(`${dest.origin}/api/history/youtube-writeback/ack`, {
            method: 'POST',
            headers: postHeaders,
            body: JSON.stringify({ items: acks }),
          })
        }
      } catch { /* app closed or older build */ }
    }
  })()

  writebackInFlight = run
  try {
    await run
  } finally {
    if (writebackInFlight === run) writebackInFlight = null
  }
}

/* ── Two-way Likes & Dislikes sync with YouTube ────────────────────────────
 *
 * Pushes local like / dislike / clear changes to YouTube's first-party
 * `youtubei/v1/like/{like,dislike,removelike}` endpoints using the signed-in
 * Chrome session, and pulls YouTube's Liked videos playlist (`LL`) back into
 * YT Feed.
 */
function findLikeEndpointParams(node, status, paramKey, d = 0) {
  if (!node || typeof node !== 'object' || d > 40) return ''
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findLikeEndpointParams(child, status, paramKey, d + 1)
      if (found) return found
    }
    return ''
  }
  const ep = node.likeEndpoint
  if (ep && typeof ep === 'object' && ep.status === status) {
    if (typeof ep[paramKey] === 'string' && ep[paramKey]) return ep[paramKey]
    if (typeof ep.params === 'string' && ep.params) return ep.params
  }
  for (const k of Object.keys(node)) {
    const found = findLikeEndpointParams(node[k], status, paramKey, d + 1)
    if (found) return found
  }
  return ''
}

function buildInnertubeHeaders(tube, authHeader) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Origin': 'https://www.youtube.com',
    'X-YouTube-Client-Name': '1',
    'X-Goog-AuthUser': tube.sessionIndex || '0',
  }
  if (authHeader) headers.Authorization = authHeader
  if (tube.clientVersion) headers['X-YouTube-Client-Version'] = tube.clientVersion
  if (tube.visitorData) headers['X-Goog-Visitor-Id'] = tube.visitorData
  if (tube.delegatedSessionId) headers['X-Goog-PageId'] = tube.delegatedSessionId
  return headers
}

async function pushLikeToYouTube({ youtube_id, rating }) {
  if (!VIDEO_ID_RE.test(youtube_id || '')) throw new Error('Invalid video id')
  const spec = {
    like: { path: 'like', status: 'LIKE', paramKey: 'likeParams' },
    dislike: { path: 'dislike', status: 'DISLIKE', paramKey: 'dislikeParams' },
    none: { path: 'removelike', status: 'INDIFFERENT', paramKey: 'removeLikeParams' },
  }[rating]
  if (!spec) throw new Error(`Unsupported rating: ${rating}`)

  await ensureYouTubeOriginRule()
  const pageRes = await fetch(`https://www.youtube.com/watch?v=${youtube_id}`, {
    credentials: 'include',
  })
  if (!pageRes.ok) throw new Error(`YouTube watch page returned HTTP ${pageRes.status}`)
  const html = await pageRes.text()
  if (/"LOGGED_IN"\s*:\s*false/.test(html)) {
    throw new Error('Sign in to YouTube in Chrome to sync likes.')
  }

  const tube = extractInnertube(html)
  if (!tube) throw new Error('Could not read YouTube session config.')
  const authHeader = await buildYouTubeAuthHeader()
  if (!authHeader) throw new Error('Sign in to YouTube in Chrome to sync likes.')

  const initial = extractJson(html, 'ytInitialData')
  const params = initial ? findLikeEndpointParams(initial, spec.status, spec.paramKey) : ''
  const payload = {
    context: tube.context,
    target: { videoId: youtube_id },
  }
  if (params) payload.params = params

  const res = await fetch(`https://www.youtube.com/youtubei/v1/like/${spec.path}?key=${tube.key}`, {
    method: 'POST',
    credentials: 'include',
    headers: buildInnertubeHeaders(tube, authHeader),
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`YouTube ${spec.path} failed (HTTP ${res.status})`)
  return { ok: true }
}

function fromPlaylistVideoRenderer(r) {
  const id = r?.videoId
  if (!id || !VIDEO_ID_RE.test(id)) return null
  const owner = r.shortBylineText?.runs?.[0]
  const thumbs = r.thumbnail?.thumbnails || []
  const secs = parseInt(r.lengthSeconds ?? '0', 10) || parseClockSeconds(ytText(r.lengthText))
  return {
    youtube_id: id,
    title: ytText(r.title),
    channel_id: owner?.navigationEndpoint?.browseEndpoint?.browseId || '',
    channel_name: owner?.text || '',
    channel_thumbnail: '',
    thumbnail_url: thumbs.length ? thumbs[thumbs.length - 1].url : '',
    duration_seconds: secs,
    is_short: Boolean(r.navigationEndpoint?.reelWatchEndpoint),
  }
}

function readPlaylistVideos(node, out = [], d = 0) {
  if (!node || typeof node !== 'object' || d > 40) return out
  if (Array.isArray(node)) {
    for (const child of node) readPlaylistVideos(child, out, d + 1)
    return out
  }
  if (node.playlistVideoRenderer) {
    const v = fromPlaylistVideoRenderer(node.playlistVideoRenderer)
    if (v) out.push(v)
    return out
  }
  if (node.lockupViewModel) {
    const v = fromHomeLockup(node.lockupViewModel)
    if (v) out.push(v)
    return out
  }
  for (const k of Object.keys(node)) {
    readPlaylistVideos(node[k], out, d + 1)
  }
  return out
}

async function fetchYouTubeLikedVideos() {
  await ensureYouTubeOriginRule()
  const res = await fetch('https://www.youtube.com/playlist?list=LL', { credentials: 'include' })
  if (!res.ok) throw new Error(`YouTube Liked videos returned HTTP ${res.status}`)
  const html = await res.text()
  if (/"LOGGED_IN"\s*:\s*false/.test(html)) {
    throw new Error('Sign in to YouTube in Chrome to sync likes.')
  }

  const data = extractJson(html, 'ytInitialData')
  if (!data) throw new Error('Could not read YouTube Liked videos data.')

  const videos = readPlaylistVideos(data.contents || data)
  const seen = new Set(videos.map((v) => v.youtube_id))
  const tube = extractInnertube(html)
  let token = findContinuation(data.contents || data)
  const authHeader = token ? await buildYouTubeAuthHeader() : ''

  for (let page = 0; page < LIKES_EXTRA_PAGES && token && tube && seen.size < LIKES_MAX_VIDEOS; page++) {
    try {
      const next = await fetch(`https://www.youtube.com/youtubei/v1/browse?key=${tube.key}`, {
        method: 'POST',
        credentials: 'include',
        headers: buildInnertubeHeaders(tube, authHeader),
        body: JSON.stringify({ context: tube.context, continuation: token }),
      })
      if (!next.ok) break
      const blob = await next.json()
      const root = blob.onResponseReceivedActions || blob.continuationContents || blob
      const more = readPlaylistVideos(root)
      if (!more.length) break
      let addedAny = false
      for (const v of more) {
        if (seen.has(v.youtube_id)) continue
        seen.add(v.youtube_id)
        videos.push(v)
        addedAny = true
        if (seen.size >= LIKES_MAX_VIDEOS) break
      }
      if (!addedAny) break
      token = findContinuation(root)
    } catch {
      break
    }
  }

  const unique = []
  const outSeen = new Set()
  for (const v of videos) {
    if (outSeen.has(v.youtube_id)) continue
    outSeen.add(v.youtube_id)
    unique.push(v)
    if (unique.length >= LIKES_MAX_VIDEOS) break
  }
  return { videos: unique, complete: !token }
}

let likesWritebackInFlight = null

async function flushYouTubeLikesWriteback() {
  if (likesWritebackInFlight) return await likesWritebackInFlight
  const run = (async () => {
    const destinations = await reachableHomeDestinations()
    if (!destinations.length) return
    for (const dest of destinations) {
      try {
        const headers = dest.apiKey ? { Authorization: `Bearer ${dest.apiKey}` } : {}
        const res = await fetch(`${dest.origin}/api/likes/writeback/pending`, {
          headers,
          signal: AbortSignal.timeout(2500),
        })
        if (!res.ok) continue
        const body = await res.json().catch(() => null)
        if (!body?.enabled || !Array.isArray(body.items) || !body.items.length) continue

        const acks = []
        for (const item of body.items.slice(0, 10)) {
          try {
            await pushLikeToYouTube(item)
            acks.push({ youtube_id: item.youtube_id, rating: item.rating, ok: true })
          } catch (err) {
            acks.push({
              youtube_id: item.youtube_id,
              rating: item.rating,
              ok: false,
              error: String(err?.message || err),
            })
            if (/sign in/i.test(String(err?.message || err))) break
          }
        }
        if (acks.length) {
          await fetch(`${dest.origin}/api/likes/writeback/ack`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ items: acks }),
          })
        }
      } catch { /* app closed or older build */ }
    }
  })()

  likesWritebackInFlight = run
  try {
    await run
  } finally {
    if (likesWritebackInFlight === run) likesWritebackInFlight = null
  }
}

let likesSyncInFlight = null

async function syncYouTubeLikes({ targetOrigin = null, quiet = false } = {}) {
  if (likesSyncInFlight) return await likesSyncInFlight
  const run = (async () => {
    await flushYouTubeLikesWriteback()
    const explicit = targetOrigin ? await resolveExplicitHomeDestination(targetOrigin) : null
    const destinations = targetOrigin ? (explicit ? [explicit] : []) : await reachableHomeDestinations()
    if (!destinations.length) {
      if (quiet) return { skipped: true }
      throw new Error('YT Feed is not running.')
    }

    const { videos, complete } = await fetchYouTubeLikedVideos()
    let delivered = 0
    let lastData = null
    let firstError = null
    for (const dest of destinations) {
      try {
        const headers = { 'Content-Type': 'application/json' }
        if (dest.apiKey) headers.Authorization = `Bearer ${dest.apiKey}`
        const res = await fetch(`${dest.origin}/api/likes/sync`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ videos, complete }),
        })
        if (res.ok) {
          delivered++
          lastData = await res.json().catch(() => ({ ok: true, count: videos.length }))
        } else if (!firstError) {
          let detail = null
          try { detail = (await res.json())?.detail || null } catch { /* ignore */ }
          firstError = new Error(detail || `HTTP ${res.status}`)
        }
      } catch (err) {
        if (!firstError) firstError = err instanceof Error ? err : new Error(String(err))
      }
    }
    if (delivered === 0) {
      const err = firstError || new Error('Failed to sync liked videos to YT Feed.')
      if (quiet) return { ok: false, error: err.message }
      throw err
    }
    return lastData || { ok: true, count: videos.length }
  })()

  likesSyncInFlight = run
  try {
    return await run
  } finally {
    if (likesSyncInFlight === run) likesSyncInFlight = null
  }
}

async function checkPendingLikesSync() {
  try {
    const destinations = await reachableHomeDestinations()
    if (!destinations.length) return
    const pendingDests = (await Promise.all(destinations.map(async (dest) => {
      try {
        const headers = dest.apiKey ? { Authorization: `Bearer ${dest.apiKey}` } : {}
        const res = await fetch(`${dest.origin}/api/likes/sync/pending`, {
          headers,
          signal: AbortSignal.timeout(2000),
        })
        if (!res.ok) return null
        const status = await res.json()
        return status?.enabled && status?.requested ? dest : null
      } catch {
        return null
      }
    }))).filter(Boolean)

    if (!pendingDests.length) return
    try {
      await syncYouTubeLikes({ quiet: true })
    } catch (err) {
      const msg = String(err?.message || err)
      await Promise.all(pendingDests.map(async (dest) => {
        try {
          const headers = { 'Content-Type': 'application/json' }
          if (dest.apiKey) headers.Authorization = `Bearer ${dest.apiKey}`
          await fetch(`${dest.origin}/api/likes/sync/error`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ error: msg }),
          })
        } catch { /* ignore */ }
      }))
    }
  } catch { /* app closed or offline */ }
}

async function quietSyncLikes() {
  try {
    await syncYouTubeLikes({ quiet: true })
  } catch { /* signed out or app closed */ }
}

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === HOME_SYNC_ALARM) {
    void quietSyncHome()
    void quietSyncLikes()
  } else if (alarm?.name === HOME_POLL_ALARM) {
    void checkPendingHomeRefresh()
    void flushYouTubeHistoryWriteback()
    void flushYouTubeLikesWriteback()
    void checkPendingLikesSync()
  }
})

chrome.webNavigation?.onCompleted?.addListener((details) => {
  void maybeSyncOnHomeVisit(details)
}, YOUTUBE_NAV_FILTER)

chrome.webNavigation?.onBeforeNavigate?.addListener((details) => {
  void handleNavigation(details, { fromHistory: false })
}, YOUTUBE_NAV_FILTER)

chrome.webNavigation?.onHistoryStateUpdated?.addListener((details) => {
  void handleNavigation(details, { fromHistory: true })
  void maybeSyncOnHomeVisit(details)
}, YOUTUBE_NAV_FILTER)

chrome.tabs?.onRemoved?.addListener((tabId) => {
  void setBypass(tabId, null)
  void setHandedOff(tabId, null)
})

chrome.action?.onClicked?.addListener(async () => {
  const current = await config()
  const next = { ...current, interceptVideos: !current.interceptVideos }
  configMemo = next
  await chrome.storage.local.set({ [CONFIG_KEY]: next })
  await syncActionBadge(next.interceptVideos)
})

async function initBadge() {
  const { interceptVideos } = await config()
  await syncActionBadge(interceptVideos)
}
chrome.runtime?.onInstalled?.addListener(() => {
  void initBadge()
  void ensureHomeAlarms()
  void quietSyncHome()
  void flushYouTubeHistoryWriteback()
  void quietSyncLikes()
})
chrome.runtime?.onStartup?.addListener(() => {
  void initBadge()
  void ensureHomeAlarms()
  void quietSyncHome()
  void flushYouTubeHistoryWriteback()
  void quietSyncLikes()
})
void initBadge()
void ensureHomeAlarms()

const HANDLERS = {
  'save-watch-later': (msg) => saveWatchLater(msg.videoId),
  'import-playlist': (msg) => importPlaylist(msg),
  'sync-youtube-home': (msg, sender) => syncYouTubeHome({ targetOrigin: originOfSender(sender) || msg.origin || null }),
  'sync-youtube-likes': (msg, sender) => syncYouTubeLikes({ targetOrigin: originOfSender(sender) || msg.origin || null }),
  // `force` skips the TTL — the caller knows something the timer doesn't, e.g.
  // the tab was just switched back to from the app.
  'saved-ids': async (msg) => ({ ids: await savedIds(msg.force) }),
  'playlists': async (msg) => ({ playlists: await playlists(msg.force) }),
  'playlists-containing': async (msg) => ({ ids: await playlistsContaining(msg.videoId) }),
  'playlist-create': (msg) => createPlaylist(msg.name),
  'playlist-add': (msg) => addToPlaylist(msg.playlistId, msg.videoId),
  'playlist-remove': (msg) => removeFromPlaylist(msg.playlistId, msg.videoId),
  'channel-ids': async (msg) => ({ ids: await channelIds(msg.force) }),
  'add-channel': (msg) => addChannel(msg.url),
  'history-sync': async (msg) => ({ enabled: await historySync(msg.force) }),
  // The content script's only way to know where the app lives — see the note
  // at the top about why it doesn't keep its own copy.
  // `desktop`: the Mac app answered, so videos open there rather than in a tab.
  'app-origin': async (msg) => {
    if (msg.force) targetMemo = null
    const { origin, desktop } = await target()
    return { origin, desktop }
  },
  // Used by open-in-app.js to know whether plain YouTube video clicks should
  // be intercepted synchronously before YouTube's SPA router runs.
  'intercept-state': async (msg) => {
    if (msg.force) targetMemo = null
    const [{ interceptVideos }, { origin, desktop, reachable }] = await Promise.all([
      config(),
      target(),
    ])
    return { enabled: interceptVideos, origin, desktop, reachable }
  },
  // Open a video in the Mac app (via /api/desktop/open or ytfeed://) or web app.
  'open-video': (msg) => openVideo(msg.videoId, msg.t),
  // Mark a video ID as allowed on YouTube in this tab (e.g. Option-click).
  'allow-video': async (msg, sender) => {
    if (sender?.tab?.id != null && VIDEO_ID_RE.test(msg.videoId || '')) {
      await setBypass(sender.tab.id, msg.videoId)
    }
    return { allowed: true }
  },
  // Checked by open-in-app.js when a watch page finishes loading: if this tab's
  // video was just handed off to the Mac app, pause YouTube's autoplay.
  'check-handed-off': async (msg, sender) => ({
    handedOff: await consumeHandedOff(sender?.tab?.id, msg.videoId),
  }),
  // Sent by marker.js from the app's own page. `changed` is for the log more
  // than the caller — the storage listener below does the cache clearing.
  'app-identity': async (msg, sender) => ({
    changed: await adoptIdentity(msg.origin, msg.apiKey, sender),
  }),
  'report-progress': (msg) => reportProgress(msg.videoId, msg.position, msg.duration),
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = HANDLERS[msg?.type]
  if (!handler) return

  ;(async () => {
    try {
      const data = await handler(msg, sender)
      sendResponse({ ok: true, ...data })
    } catch (err) {
      // The app being closed is the everyday case, not an exception: report it
      // like any other failure and let the button say so.
      sendResponse({ ok: false, error: String(err) })
    }
  })()

  // Keeps the message channel open for the async reply above.
  return true
})
