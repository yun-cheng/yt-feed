/** ⌘-, Ctrl- or Shift-click on a link: the browser (or the Mac app) opens it
 *  in a new tab or window, so the page does nothing of its own. A link's own
 *  click handler returns early on it, leaving the link to do it. */
export function opensElsewhere(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) {
  return e.metaKey || e.ctrlKey || e.shiftKey
}

/** Validate that an external URL from a backend payload uses https:// before
 *  opening it in a browser window or rendering it as an anchor href. */
export function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

/** A YouTube address that opens on YouTube. The Mac app and the browser
 *  extension turn a plain YouTube link into the app's own page for that video
 *  or channel; the mark (the same in `desktop/links.js` and the extension)
 *  tells both to leave this one be. Every "Open on YouTube" goes through here. */
export function onYouTube(url: string) {
  return `${url}#ytfeed-web`
}
