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

const SCHEME = 'ytfeed'
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/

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

module.exports = { SCHEME, pathFor }
