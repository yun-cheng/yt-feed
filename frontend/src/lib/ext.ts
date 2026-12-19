/**
 * The optional companion extension (see `extension/` at the repo root).
 *
 * The app works the same with or without it — everything here answers one
 * question, and both answers are supported paths that ship.
 */

// Set by the extension's content script at document_start, so it's already
// present by the time any of this runs. See extension/marker.js.
const MARKER = 'ytfeedEmbedClean'

let cached: boolean | null = null

/**
 * Whether YouTube's own overlays are being stripped from embedded players.
 *
 * Read ONCE and cached for the life of the page, deliberately. `controls` is a
 * playerVar baked into the iframe URL when the player is constructed, so an
 * answer that changed mid-session would leave already-built players disagreeing
 * with the bar drawn over them. Installing or removing the extension takes
 * effect on the next reload, which is when its stylesheet takes effect anyway.
 */
export function hasCleanEmbed(): boolean {
  if (cached === null) cached = document.documentElement.dataset[MARKER] === '1'
  return cached
}

/** Test seam: drops the cache so a case can set the marker and re-ask. */
export function resetCleanEmbedCache() {
  cached = null
}

/** Whether the companion extension in this browser tab supports YouTube Home sync. */
export function hasHomeSync(): boolean {
  return document.documentElement.dataset.ytfeedHomeSync === '1'
}

export type HomeSyncResult = {
  ok: boolean
  count?: number
  synced_at?: string | null
  error?: string | null
}

/** Ask the companion extension (via `marker.js`) to sync YouTube Home now. */
export function requestExtensionHomeSync(timeoutMs = 20_000): Promise<HomeSyncResult> {
  if (!hasHomeSync()) {
    return Promise.resolve({ ok: false, error: 'Extension not detected in this browser.' })
  }
  const requestId = `home-${Date.now()}-${Math.random().toString(36).slice(2)}`
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      window.removeEventListener('message', onMessage)
      resolve({ ok: false, error: 'Timed out waiting for the Chrome extension.' })
    }, timeoutMs)

    function onMessage(event: MessageEvent) {
      if (event.source !== window) return
      const data = event.data
      if (!data || data.type !== 'ytfeed-sync-home-response' || data.requestId !== requestId) return
      window.clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      resolve({
        ok: Boolean(data.ok),
        count: typeof data.count === 'number' ? data.count : 0,
        synced_at: typeof data.synced_at === 'string' ? data.synced_at : null,
        error: typeof data.error === 'string' ? data.error : null,
      })
    }

    window.addEventListener('message', onMessage)
    window.postMessage({ type: 'ytfeed-sync-home-request', requestId }, window.location.origin)
  })
}

/** Ask the companion extension (via `marker.js`) to sync YouTube likes now. */
export function requestExtensionLikesSync(timeoutMs = 20_000): Promise<HomeSyncResult> {
  if (!hasHomeSync()) {
    return Promise.resolve({ ok: false, error: 'Extension not detected in this browser.' })
  }
  const requestId = `likes-${Date.now()}-${Math.random().toString(36).slice(2)}`
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      window.removeEventListener('message', onMessage)
      resolve({ ok: false, error: 'Timed out waiting for the Chrome extension.' })
    }, timeoutMs)

    function onMessage(event: MessageEvent) {
      if (event.source !== window) return
      const data = event.data
      if (!data || data.type !== 'ytfeed-sync-likes-response' || data.requestId !== requestId) return
      window.clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      resolve({
        ok: Boolean(data.ok),
        count: typeof data.count === 'number' ? data.count : 0,
        synced_at: typeof data.synced_at === 'string' ? data.synced_at : null,
        error: typeof data.error === 'string' ? data.error : null,
      })
    }

    window.addEventListener('message', onMessage)
    window.postMessage({ type: 'ytfeed-sync-likes-request', requestId }, window.location.origin)
  })
}
