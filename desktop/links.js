// ytfeed:// links: how the browser extension opens a video in the Mac app.
//
//   ytfeed://watch/<video id>          that video
//   ytfeed://watch/<video id>?t=<s>    from that many seconds in
//   ytfeed://open                      just bring the app forward
//
// macOS hands the link to the app (starting it if need be), and the app turns it
// into a page of its own. Nothing else in a link is trusted: an id is YouTube's
// eleven characters and `t` a whole number, so a link can't point the window
// anywhere but a watch page.

const path = require('node:path')
const { fileURLToPath } = require('node:url')

const SCHEME = 'ytfeed'
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
// Appended to YouTube links opened deliberately in the browser ("Open on
// YouTube", "Open Link in Browser") so neither this app nor the Chrome
// extension redirects them back into YT Feed.
const BROWSER_HASH = '#ytfeed-web'

/** The app path a link opens, or null for a link this app doesn't make. */
function pathFor(raw) {
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== `${SCHEME}:`) return null
  if (url.hostname === 'open' || (url.hostname === '' && url.pathname.replace(/\/+/g, '') === '')) return '/'
  if (url.hostname !== 'watch') return null
  const id = url.pathname.replace(/^\/+|\/+$/g, '')
  if (!VIDEO_ID.test(id)) return null
  const t = url.searchParams.get('t')
  return /^\d{1,6}$/.test(t || '') && Number(t) > 0 ? `/watch/${id}?t=${Number(t)}` : `/watch/${id}`
}

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'])

/** A YouTube address as a page of this app, or null if the app has none for
 *  it: a video (watch, Shorts, youtu.be) or a channel by its id. The cards
 *  link to YouTube itself, so a browser's middle click opens YouTube; in the
 *  app, the same click opens the app's own page in a tab. */
function youtubePath(raw) {
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.hash === BROWSER_HASH) return null
  const host = url.hostname.toLowerCase()
  const parts = url.pathname.split('/').filter(Boolean)
  let id = null
  if (host === 'youtu.be' && parts.length === 1) id = parts[0]
  else if (YOUTUBE_HOSTS.has(host)) {
    if (parts.length === 1 && parts[0] === 'watch') id = url.searchParams.get('v')
    else if (parts.length === 2 && (parts[0] === 'shorts' || parts[0] === 'live')) id = parts[1]
    else if (parts.length === 2 && parts[0] === 'channel' && CHANNEL_ID.test(parts[1])) return `/channel/${parts[1]}`
  }
  if (!id || !VIDEO_ID.test(id)) return null
  // t=90 or t=90s; YouTube's 1m30s form too.
  const t = url.searchParams.get('t') || ''
  const m = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/.exec(t)
  const seconds = m && t ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0
  return seconds > 0 ? `/watch/${id}?t=${seconds}` : `/watch/${id}`
}

/** Tag a YouTube link that is being sent to the browser on purpose, so the
 *  extension leaves it there instead of bouncing it straight back here. */
function markBrowserUrl(raw) {
  if (!youtubePath(raw)) return raw
  const url = new URL(raw)
  url.hash = BROWSER_HASH
  return url.href
}

/** Only http(s) URLs may be handed to shell.openExternal (blocks file:, smb:, javascript:, etc.). */
function isSafeExternalUrl(raw) {
  if (typeof raw !== 'string') return false
  try {
    const { protocol } = new URL(raw)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** Only explicit bundled desktop HTML files under `desktopDir` may be loaded over file:. */
function isBundledDesktopFile(raw, desktopDir, allowedFiles = ['status.html']) {
  if (typeof raw !== 'string' || typeof desktopDir !== 'string') return false
  let url
  try { url = new URL(raw) } catch { return false }
  if (url.protocol !== 'file:') return false
  if (url.hostname && url.hostname !== 'localhost') return false
  let filePath
  try { filePath = path.resolve(fileURLToPath(url)) } catch { return false }
  const base = path.resolve(desktopDir)
  return allowedFiles.some((name) => filePath === path.join(base, name))
}

/** Only the app's own /tab-overview page may be loaded inside the overview view. */
function isOverviewUrl(raw, isAppUrl) {
  if (typeof raw !== 'string' || !isAppUrl(raw)) return false
  try { return new URL(raw).pathname === '/tab-overview' } catch { return false }
}

module.exports = {
  SCHEME, BROWSER_HASH, pathFor, youtubePath, markBrowserUrl,
  isSafeExternalUrl, isBundledDesktopFile, isOverviewUrl,
}
