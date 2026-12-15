/**
 * Which app the extension talks to (`extension/background.js`), and whether it
 * is the Mac app, which decides how "open in YT Feed" opens a video: a
 * ytfeed:// link that brings the Mac app forward, or a browser tab.
 *
 * The worker is loaded once per case with a fresh `chrome` and `fetch`, and
 * asked the way the content script asks it, through its message listener.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

type Reply = { ok: boolean, origin?: string, desktop?: boolean }
type Listener = (msg: unknown, sender: unknown, respond: (r: Reply) => void) => boolean | void

/** The apps that answer, by origin, and what their /api/health says. */
async function loadWorker(stored: Record<string, unknown>, up: Record<string, { desktop?: boolean }>) {
  vi.resetModules()
  let listener: Listener | null = null
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async () => ({ config: stored }),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: { addListener: () => {} },
    },
    runtime: { onMessage: { addListener: (fn: Listener) => { listener = fn } } },
  })
  const calls: { url: string, auth: string | null }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization') })
    const origin = new URL(url).origin
    if (!(origin in up)) throw new TypeError('Failed to fetch')
    if (url.endsWith('/api/health')) return new Response(JSON.stringify({ status: 'ok', ...up[origin] }))
    return new Response('[]')
  }))
  // @ts-expect-error -- untyped side-effect import
  await import('../../../extension/background.js')
  const ask = (msg: unknown) => new Promise<Reply>((resolve) => listener!(msg, {}, resolve))
  return { ask, calls }
}

describe('the app the extension talks to', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is the configured one when it answers, opened in a tab', async () => {
    const { ask } = await loadWorker({ origin: 'http://localhost:5173' }, { 'http://localhost:5173': {} })
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:5173', desktop: false })
  })

  it("is the Mac app when that's what the configured address is", async () => {
    const { ask } = await loadWorker({ origin: 'http://localhost:47800' }, { 'http://localhost:47800': { desktop: true } })
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:47800', desktop: true })
  })

  it("falls back to the Mac app when the configured one doesn't answer", async () => {
    const { ask } = await loadWorker({ origin: 'http://localhost:5173', apiKey: 'k' }, { 'http://localhost:47800': { desktop: true } })
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:47800', desktop: true })
  })

  it("doesn't send the Mac app a key that was set for another address", async () => {
    const { ask, calls } = await loadWorker({ origin: 'http://localhost:5173', apiKey: 'k' }, { 'http://localhost:47800': { desktop: true } })
    await ask({ type: 'saved-ids', force: true })
    const save = calls.find((c) => !c.url.endsWith('/api/health'))!
    expect(save.url.startsWith('http://localhost:47800/')).toBe(true)
    expect(save.auth).toBeNull()
  })

  it('keeps the key for the address it was set for', async () => {
    const { ask, calls } = await loadWorker({ origin: 'http://localhost:5173', apiKey: 'k' }, { 'http://localhost:5173': {} })
    await ask({ type: 'saved-ids', force: true })
    expect(calls.find((c) => !c.url.endsWith('/api/health'))!.auth).toBe('Bearer k')
  })

  it('with nothing answering, stays on the configured one', async () => {
    const { ask } = await loadWorker({}, {})
    expect(await ask({ type: 'app-origin' })).toEqual({ ok: true, origin: 'http://localhost:5173', desktop: false })
  })
})
