// The rules of the tab strip, apart from any window: where a tab goes, which
// one is shown after a close, what ⌘1–9 pick, and the tabs saved between
// launches. Pure, so they're tested without Electron (test/tabs.test.js);
// main.js keeps the windows and pages.

/** Where a tab opened from the one at `active` goes: right after it, as in
 *  Safari, so a link's tab sits beside the page it came from. ⌘T's goes last. */
function insertIndex(count, active, { atEnd = false } = {}) {
  if (atEnd || active < 0 || active >= count) return count
  return active + 1
}

/** The tab shown after closing the one at `closing`, if it was the one shown:
 *  the one to its right, else the one to its left (as in Chrome and Safari).
 *  Indexes are of the strip after the close. */
function afterClose(count, closing, active) {
  const left = count - 1
  if (left <= 0) return -1
  if (closing !== active) return active > closing ? active - 1 : active
  return Math.min(closing, left - 1)
}

// ── Openers, as Chrome keeps them ──────────────────────────────────────────
//
// A tab opened from a link remembers the tab it came from (its opener). Tabs
// opened from one page line up after it in the order they were opened, and
// closing one goes to its next sibling, else back to the page it came from.
// Going to an unrelated tab forgets all that, as in Chrome: from then on a
// close shows the tab beside it. `tabs` here are [{ id, opener }] in strip
// order, `opener` an id or null.

/** Where a tab opened from the tab `openerId` goes: after the opener and
 *  any tabs already opened from it. */
function linkInsertIndex(tabs, openerId) {
  const at = tabs.findIndex((t) => t.id === openerId)
  if (at < 0) return tabs.length
  let i = at + 1
  while (i < tabs.length && tabs[i].opener === openerId) i++
  return i
}

/** The tab shown after closing the one at `closing`: if it was shown and has
 *  an opener still here, its next sibling (right, then left), else the opener;
 *  otherwise as afterClose. Indexes are of the strip after the close. */
function afterCloseWithOpener(tabs, closing, active) {
  const count = tabs.length
  if (closing !== active) return afterClose(count, closing, active)
  const opener = tabs[closing] && tabs[closing].opener
  if (opener != null) {
    const shift = (i) => (i > closing ? i - 1 : i)
    for (let i = closing + 1; i < count; i++) if (tabs[i].opener === opener) return shift(i)
    for (let i = closing - 1; i >= 0; i--) if (tabs[i].opener === opener) return shift(i)
    const at = tabs.findIndex((t) => t.id === opener)
    if (at >= 0) return shift(at)
  }
  return afterClose(count, closing, active)
}

/** Going from the tab `fromId` to `toId` by your own choice (a click, ⌘1–9):
 *  whether the openers stay. Only within one family: to the tab's opener, a
 *  tab it opened, or a sibling. */
function keepsOpeners(tabs, fromId, toId) {
  const from = tabs.find((t) => t.id === fromId)
  const to = tabs.find((t) => t.id === toId)
  if (!from || !to) return false
  return from.opener === to.id || to.opener === from.id ||
    (from.opener != null && from.opener === to.opener)
}

/** ⌘1–8: that tab, if there is one. ⌘9: the last, however many there are. */
function indexForNumber(n, count) {
  if (count === 0) return -1
  if (n === 9) return count - 1
  return n - 1 < count ? n - 1 : -1
}

/** The next or previous tab, round from the last to the first and back. */
function neighbour(index, count, dir) {
  if (count === 0) return -1
  return (index + dir + count) % count
}

/** A tab moved from `from` to `to` (an index in the strip as it was): where
 *  it ends up once it's out of its old place. */
function moveTarget(from, to, count) {
  const at = to > from ? to - 1 : to
  return Math.max(0, Math.min(count - 1, at))
}

const MAX_TABS_SAVED = 100

/** A tab's icon worth keeping: an image address on the web or the app's own. */
function iconOk(icon) {
  return typeof icon === 'string' && icon.length <= 2000 && /^https?:\/\//.test(icon)
}

/** The tabs to keep for the next launch: each window's place, its tabs'
 *  addresses and titles (so a tab not yet opened can still be named), and
 *  which tab was shown. Only the app's own pages: a starting screen or an
 *  error page is nothing to come back to. */
function serializeSession(windows, isAppUrl) {
  const out = []
  for (const w of windows) {
    const tabs = w.tabs.filter((t) => isAppUrl(t.url)).slice(0, MAX_TABS_SAVED)
    if (!tabs.length) continue
    const shown = w.tabs[w.active]
    out.push({
      bounds: w.bounds,
      active: Math.max(0, tabs.indexOf(shown)),
      tabs: tabs.map((t) => ({ url: t.url, title: String(t.title || '').slice(0, 300), ...(iconOk(t.icon) ? { icon: t.icon } : {}) })),
    })
  }
  return { version: 1, windows: out }
}

/** Read what serializeSession kept, trusting nothing in it: a window is kept
 *  only with at least one tab on one of the app's pages, at a sane place. */
function parseSession(raw, isAppUrl) {
  let data
  try { data = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return [] }
  if (!data || data.version !== 1 || !Array.isArray(data.windows)) return []
  const windows = []
  for (const w of data.windows.slice(0, 20)) {
    if (!w || !Array.isArray(w.tabs)) continue
    const tabs = w.tabs
      .filter((t) => t && typeof t.url === 'string' && isAppUrl(t.url))
      .slice(0, MAX_TABS_SAVED)
      .map((t) => ({ url: t.url, title: typeof t.title === 'string' ? t.title.slice(0, 300) : '', ...(iconOk(t.icon) ? { icon: t.icon } : {}) }))
    if (!tabs.length) continue
    const b = w.bounds
    const bounds = b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width >= 200 && b.height >= 200
      ? { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }
      : null
    const active = Number.isInteger(w.active) && w.active >= 0 && w.active < tabs.length ? w.active : 0
    windows.push({ bounds, active, tabs })
  }
  return windows
}

/** The entry Back (-1) or Forward (1) goes to in a tab's history, or -1: the
 *  nearest that shows another page. Electron's own goBack leaves out a page you
 *  never clicked in, so Home from a page just opened lost the way back to it; an
 *  entry with the same address is the player inside the page moving on. */
function historyStep(urls, index, by) {
  for (let i = index + by; i >= 0 && i < urls.length; i += by) if (urls[i] !== urls[index]) return i
  return -1
}

module.exports = { historyStep, insertIndex, afterClose, linkInsertIndex, afterCloseWithOpener, keepsOpeners, indexForNumber, neighbour, moveTarget, serializeSession, parseSession, MAX_TABS_SAVED }
