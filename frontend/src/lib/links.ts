/** ⌘-, Ctrl- or Shift-click on a link: the browser (or the Mac app) opens it
 *  in a new tab or window, so the page does nothing of its own. A link's own
 *  click handler returns early on it, leaving the link to do it. */
export function opensElsewhere(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) {
  return e.metaKey || e.ctrlKey || e.shiftKey
}
