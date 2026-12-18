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
// Hash fragment tagged onto YouTube links opened deliberately in the browser
// ("Open on YouTube", "Open Link in Browser" from the Mac app) so they stay
// in Chrome rather than looping back into YT Feed.
const BROWSER_HASH = '#ytfeed-web'
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const YOUTUBE_VIDEO_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com'])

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
async function adoptIdentity(origin, apiKey) {
  const current = await config()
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
    const body = await res.json().catch(() => ({}))
    return { desktop: body?.desktop === true }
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
  const res = await api(`/api/watch-later/by-id/${videoId}`, { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  if (data.saved) await remember(videoId)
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
  const res = await api(`/api/playlists/containing/${videoId}`)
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
  const res = await api(`/api/playlists/${playlistId}/items/by-id/${videoId}`, {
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
  const res = await api(`/api/playlists/${playlistId}/items/${videoId}`, {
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
  const res = await api(`/api/history/by-id/${videoId}`, {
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

chrome.webNavigation?.onBeforeNavigate?.addListener((details) => {
  void handleNavigation(details, { fromHistory: false })
}, YOUTUBE_NAV_FILTER)

chrome.webNavigation?.onHistoryStateUpdated?.addListener((details) => {
  void handleNavigation(details, { fromHistory: true })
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
chrome.runtime?.onInstalled?.addListener(() => { void initBadge() })
chrome.runtime?.onStartup?.addListener(() => { void initBadge() })
void initBadge()

const HANDLERS = {
  'save-watch-later': (msg) => saveWatchLater(msg.videoId),
  'import-playlist': (msg) => importPlaylist(msg),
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
  'app-identity': async (msg) => ({
    changed: await adoptIdentity(msg.origin, msg.apiKey),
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
