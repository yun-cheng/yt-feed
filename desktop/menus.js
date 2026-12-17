// The right-click menu, worked out from what was clicked. Pure, so it can be
// tested without a window: main.js turns the items into a real menu, wiring
// each `action` to what it does.
//
//   a link to a page of the app   Open Link in New Tab / New Window, Copy Link
//   a YouTube video or channel    the same, as the app's page, and Open Link in Browser
//   a link off the app            Open Link in Browser, Copy Link
//   a text field                  Cut, Copy, Paste, Select All (as each applies)
//   selected text                 Copy
//
// Anything else gets no menu at all, as before: an empty one would be a menu
// that does nothing.

/**
 * @param {object} params  Electron's context-menu params (the parts used here):
 *   linkURL, isEditable, selectionText, editFlags
 * @param {(url: string) => boolean} isAppUrl
 * @param {(url: string) => string | null} [appUrlFor]  the app's own address
 *   for a link off it (a YouTube video), or null
 * @returns {Array<{ action?: string, label?: string, url?: string, role?: string, enabled?: boolean, type?: string }>}
 */
function contextMenuItems(params, isAppUrl, appUrlFor = () => null) {
  const items = []
  const link = params.linkURL || ''
  if (link && /^https?:/i.test(link)) {
    const inApp = isAppUrl(link) ? link : appUrlFor(link)
    if (inApp) {
      items.push(
        { action: 'open-tab', label: 'Open Link in New Tab', url: inApp },
        { action: 'open-window', label: 'Open Link in New Window', url: inApp },
      )
      if (inApp !== link) items.push({ action: 'open-browser', label: 'Open Link in Browser', url: link })
    } else {
      items.push({ action: 'open-browser', label: 'Open Link in Browser', url: link })
    }
    items.push({ type: 'separator' }, { action: 'copy-link', label: 'Copy Link', url: link })
  }
  const flags = params.editFlags || {}
  const edit = []
  if (params.isEditable) {
    edit.push(
      { role: 'cut', enabled: !!flags.canCut },
      { role: 'copy', enabled: !!flags.canCopy },
      { role: 'paste', enabled: !!flags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', enabled: !!flags.canSelectAll },
    )
  } else if ((params.selectionText || '').trim()) {
    edit.push({ role: 'copy' })
  }
  if (edit.length && items.length) items.push({ type: 'separator' })
  return items.concat(edit)
}

module.exports = { contextMenuItems }
