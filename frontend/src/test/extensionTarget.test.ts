/**
 * Which app the extension talks to (`extension/background.js`), how videos are
 * opened (Mac app first via /api/desktop/open or ytfeed://, then web app), and
 * how top-level YouTube video navigations are intercepted across sites.
 *
 * The worker is loaded once per case with a fresh `chrome` and `fetch`, and
 * driven through its message, webNavigation, and action listeners.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

type Reply = {
  ok: boolean
  origin?: string
  desktop?: boolean
  reachable?: boolean
  enabled?: boolean
  opened?: boolean
  method?: string
  url?: string
}
type MsgListener = (msg: unknown, sender: unknown, respond: (r: Reply) => void) => boolean | void
type NavListener = (details: { tabId: number, frameId: number, url: string }) => void
type ActionListener = () => Promise<void> | void

type UpMap = Record<string, { desktop?: boolean, canOpen?: boolean }>

/** The apps that answer, by origin, and what their /api/health & /api/desktop/open do. */
async function loadWorker(
  stored: Record<string, unknown>,
  up: UpMap,
  opts: { tabUrl?: string, windowTabs?: number } = {},
) {
  vi.resetModules()
  let msgListener: MsgListener | null = null
  let beforeNav: NavListener | null = null
  let historyNav: NavListener | null = null
  let actionClick: ActionListener | null = null
  const storageState: Record<string, unknown> = { config: { ...stored } }
  const sessionState: Record<string, unknown> = {}
  const storageListeners: Array<(changes: Record<string, { oldValue?: unknown, newValue?: unknown }>, area: string) => void> = []

  const tabOps: Array<{ op: string, tabId?: number, url?: string, msg?: unknown }> = []
  let currentTabUrl = opts.tabUrl ?? ''
  const windowTabs = opts.windowTabs ?? 2
  const badgeHistory: string[] = []

  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storageState[key] }),
        set: async (obj: Record<string, unknown>) => {
          const changes: Record<string, { oldValue?: unknown, newValue?: unknown }> = {}
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: storageState[k], newValue: v }
            storageState[k] = v
          }
          for (const fn of storageListeners) fn(changes, 'local')
        },
        remove: async () => {},
      },
      session: {
        get: async (key: string) => ({ [key]: sessionState[key] }),
        set: async (obj: Record<string, unknown>) => Object.assign(sessionState, obj),
      },
      onChanged: { addListener: (fn: (c: Record<string, { oldValue?: unknown, newValue?: unknown }>, a: string) => void) => { storageListeners.push(fn) } },
    },
    runtime: {
      onMessage: { addListener: (fn: MsgListener) => { msgListener = fn } },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
    },
    action: {
      onClicked: { addListener: (fn: ActionListener) => { actionClick = fn } },
      setBadgeText: async ({ text }: { text: string }) => { badgeHistory.push(text) },
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    webNavigation: {
      onBeforeNavigate: { addListener: (fn: NavListener) => { beforeNav = fn } },
      onHistoryStateUpdated: { addListener: (fn: NavListener) => { historyNav = fn } },
    },
    tabs: {
      get: async (tabId: number) => ({ id: tabId, url: currentTabUrl, windowId: 1 }),
      query: async () => Array.from({ length: windowTabs }, (_, i) => ({ id: i + 1 })),
      remove: async (tabId: number) => { tabOps.push({ op: 'remove', tabId }) },
      update: async (tabId: number, info: { url?: string }) => {
        if (info.url) currentTabUrl = info.url
        tabOps.push({ op: 'update', tabId, url: info.url })
      },
      goBack: async (tabId: number) => { tabOps.push({ op: 'goBack', tabId }) },
      sendMessage: async (tabId: number, msg: unknown) => { tabOps.push({ op: 'sendMessage', tabId, msg }) },
      onRemoved: { addListener: () => {} },
    },
  })

  const calls: { url: string, auth: string | null, body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization'), body })
    const origin = new URL(url).origin
    if (!(origin in up)) throw new TypeError('Failed to fetch')
    if (url.endsWith('/api/health')) {
      return new Response(JSON.stringify({ status: 'ok', desktop: up[origin].desktop === true }))
    }
    if (url.endsWith('/api/desktop/open')) {
      if (up[origin].canOpen === false) return new Response('Not Found', { status: 404 })
      return new Response(JSON.stringify({ opened: true }))
    }
    return new Response('[]')
  }))

  // @ts-expect-error -- untyped side-effect import
  await import('../../../extension/background.js')
  const ask = (msg: unknown, sender: unknown = {}) => new Promise<Reply>((resolve) => msgListener!(msg, sender, resolve))
  const flush = () => new Promise((r) => setTimeout(r, 20))
  return {
    ask,
    calls,
    tabOps,
    badgeHistory,
    storageState,
    navigate: async (url: string, { tabId = 1, frameId = 0, history = false } = {}) => {
      ;(history ? historyNav! : beforeNav!)({ tabId, frameId, url })
      await flush()
    },
    clickAction: async () => { await actionClick!(); await flush() },
  }
}

describe('the app the extension talks to', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('prefers the Mac app over the configured web app when both answer', async () => {
    const { ask } = await loadWorker(
      { origin: 'http://localhost:5173', apiKey: 'k' },
      { 'http://localhost:5173': {}, 'http://localhost:47800': { desktop: true } },
    )
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:47800', desktop: true })
  })

  it('falls back to the configured web app when the Mac app is closed', async () => {
    const { ask } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:5173': {} },
    )
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:5173', desktop: false })
  })

  it('ignores an unrelated service on port 47800 that does not report desktop: true', async () => {
    const { ask } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:47800': { desktop: false }, 'http://localhost:5173': {} },
    )
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:5173', desktop: false })
  })

  it("doesn't send the Mac app a key that was set for another address", async () => {
    const { ask, calls } = await loadWorker(
      { origin: 'http://localhost:5173', apiKey: 'k' },
      { 'http://localhost:47800': { desktop: true }, 'http://localhost:5173': {} },
    )
    await ask({ type: 'saved-ids', force: true })
    const save = calls.find((c) => !c.url.endsWith('/api/health'))!
    expect(save.url.startsWith('http://localhost:47800/')).toBe(true)
    expect(save.auth).toBeNull()
  })

  it('keeps the key for the web address when falling back to it', async () => {
    const { ask, calls } = await loadWorker(
      { origin: 'http://localhost:5173', apiKey: 'k' },
      { 'http://localhost:5173': {} },
    )
    await ask({ type: 'saved-ids', force: true })
    expect(calls.find((c) => !c.url.endsWith('/api/health'))!.auth).toBe('Bearer k')
  })

  it('with nothing answering, stays on the configured one as unreachable', async () => {
    const { ask } = await loadWorker({}, {})
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:5173', desktop: false })
    expect(await ask({ type: 'intercept-state' })).toMatchObject({ ok: true, enabled: true, reachable: false })
  })
})

describe('opening YouTube video links in YT Feed', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('intercepts watch, Shorts, live and youtu.be links into the Mac app and closes a fresh tab', async () => {
    const { navigate, calls, tabOps } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:47800': { desktop: true, canOpen: true }, 'http://localhost:5173': {} },
      { tabUrl: '' },
    )
    await navigate('https://youtu.be/jNQXAC9IVRw?t=1m30s', { tabId: 10 })
    const openCall = calls.find((c) => c.url === 'http://localhost:47800/api/desktop/open')
    expect(openCall?.body).toEqual({ video_id: 'jNQXAC9IVRw', t: 90 })
    expect(tabOps).toContainEqual({ op: 'remove', tabId: 10 })

    await navigate('https://www.youtube.com/shorts/abcdefghijk', { tabId: 11 })
    const shortsCall = calls.filter((c) => c.url === 'http://localhost:47800/api/desktop/open')[1]
    expect(shortsCall?.body).toEqual({ video_id: 'abcdefghijk', t: 0 })
    expect(tabOps).toContainEqual({ op: 'remove', tabId: 11 })
  })

  it('leaves channel pages, playlists, search and embeds on YouTube', async () => {
    const { navigate, calls, tabOps } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:47800': { desktop: true, canOpen: true } },
    )
    await navigate('https://www.youtube.com/@YouTube')
    await navigate('https://www.youtube.com/channel/UCBR8-60-B28hp2BmDPdntcQ')
    await navigate('https://www.youtube.com/playlist?list=PL123')
    await navigate('https://www.youtube.com/results?search_query=cats')
    await navigate('https://www.youtube.com/embed/jNQXAC9IVRw')
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw', { frameId: 2 })
    expect(calls.filter((c) => c.url.endsWith('/api/desktop/open'))).toEqual([])
    expect(tabOps).toEqual([])
  })

  it('falls back to ytfeed:// when an older Mac app does not serve /api/desktop/open, pausing the YouTube tab', async () => {
    const { ask, navigate, tabOps } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:47800': { desktop: true, canOpen: false } },
    )
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw&t=42s', { tabId: 5 })
    expect(tabOps).toEqual([
      { op: 'sendMessage', tabId: 5, msg: { type: 'pause-video', videoId: 'jNQXAC9IVRw' } },
      { op: 'update', tabId: 5, url: 'ytfeed://watch/jNQXAC9IVRw?t=42' },
    ])
    // A freshly loaded YouTube tab can also consume the handoff flag once to pause autoplay.
    expect(await ask({ type: 'check-handed-off', videoId: 'jNQXAC9IVRw' }, { tab: { id: 5 } }))
      .toEqual({ ok: true, handedOff: true })
    expect(await ask({ type: 'check-handed-off', videoId: 'jNQXAC9IVRw' }, { tab: { id: 5 } }))
      .toEqual({ ok: true, handedOff: false })
  })

  it('steps back on YouTube SPA navigation even during ytfeed:// fallback', async () => {
    const { navigate, tabOps } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:47800': { desktop: true, canOpen: false } },
      { tabUrl: 'https://www.youtube.com/' },
    )
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw', { tabId: 6, history: true })
    expect(tabOps).toContainEqual({ op: 'update', tabId: 6, url: 'ytfeed://watch/jNQXAC9IVRw' })
    expect(tabOps).toContainEqual({ op: 'goBack', tabId: 6 })
  })

  it('falls back to the web app when the Mac app is closed', async () => {
    const { navigate, tabOps } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:5173': {} },
    )
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw&t=15', { tabId: 7 })
    expect(tabOps).toEqual([{ op: 'update', tabId: 7, url: 'http://localhost:5173/watch/jNQXAC9IVRw?t=15' }])
  })

  it('leaves YouTube alone when neither app is running', async () => {
    const { navigate, tabOps } = await loadWorker({ origin: 'http://localhost:5173' }, {})
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw', { tabId: 7 })
    expect(tabOps).toEqual([])
  })

  it('skips #ytfeed-web links and keeps bypassing after YouTube strips the hash via history update', async () => {
    const { navigate, calls, tabOps } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:47800': { desktop: true, canOpen: true } },
    )
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw&t=10s#ytfeed-web', { tabId: 9 })
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw&t=10s', { tabId: 9, history: true })
    expect(calls.filter((c) => c.url.endsWith('/api/desktop/open'))).toEqual([])
    expect(tabOps).toEqual([])
  })

  it('pauses and resumes interception when the toolbar icon is clicked', async () => {
    const { navigate, clickAction, calls, badgeHistory } = await loadWorker(
      { origin: 'http://localhost:5173' },
      { 'http://localhost:47800': { desktop: true, canOpen: true } },
    )
    await clickAction()
    expect(badgeHistory.at(-1)).toBe('OFF')
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw', { tabId: 12 })
    expect(calls.filter((c) => c.url.endsWith('/api/desktop/open'))).toEqual([])

    await clickAction()
    expect(badgeHistory.at(-1)).toBe('')
    await navigate('https://www.youtube.com/watch?v=jNQXAC9IVRw', { tabId: 12 })
    expect(calls.filter((c) => c.url.endsWith('/api/desktop/open')).length).toBe(1)
  })
})
