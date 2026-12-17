/**
 * Window settings that follow you from Mac to Mac (lib/prefs): saved here and
 * on the server, and put back from the server before the app reads them, the
 * newer copy winning.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restorePrefs, savePref } from '../lib/prefs'

type Put = { key: string, value: { v: string, t: number } }

function server(stored: Record<string, unknown> = {}, status = 200) {
  const puts: Put[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if ((init.method || 'GET') === 'GET' && url === '/api/prefs') {
      return new Response(JSON.stringify(stored), { status })
    }
    if (init.method === 'PUT' && url.startsWith('/api/prefs/')) {
      const key = decodeURIComponent(url.slice('/api/prefs/'.length))
      puts.push({ key, value: JSON.parse(JSON.parse(String(init.body)).value) })
      return new Response('{"ok":true}')
    }
    return new Response('{}', { status: 404 })
  }))
  return puts
}
const stamped = (v: string, t: number) => JSON.stringify({ v, t })

beforeEach(() => { localStorage.clear(); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('savePref', () => {
  it('keeps the setting here and sends it soon after, once', async () => {
    const puts = server()
    savePref('ytfeed:danmaku', '{"on":true}')
    savePref('ytfeed:danmaku', '{"on":false}')
    expect(localStorage.getItem('ytfeed:danmaku')).toBe('{"on":false}')
    expect(puts).toEqual([])
    await vi.advanceTimersByTimeAsync(1000)
    expect(puts.map((p) => [p.key, p.value.v])).toEqual([['ytfeed:danmaku', '{"on":false}']])
    expect(puts[0].value.t).toBeGreaterThan(0)
  })

  it('saving the value it already has is no change', async () => {
    const puts = server()
    localStorage.setItem('watch_statuses', '["unwatched"]')
    savePref('watch_statuses', '["unwatched"]')
    await vi.advanceTimersByTimeAsync(1000)
    expect(puts).toEqual([])
  })

  it('a change made just before the window closes still goes', () => {
    const puts = server()
    savePref('yt-feed-audio-v1', '{"volume":30}')
    window.dispatchEvent(new Event('pagehide'))
    expect(puts.map((p) => p.key)).toEqual(['yt-feed-audio-v1'])
  })
})

describe('restorePrefs', () => {
  it('a new Mac takes your settings from the server', async () => {
    const puts = server({ 'ytfeed:danmaku': stamped('{"opacity":0.5}', 1000), 'yt-feed-focus-mode-v1': stamped('1', 2000) })
    await restorePrefs()
    expect(localStorage.getItem('ytfeed:danmaku')).toBe('{"opacity":0.5}')
    expect(localStorage.getItem('yt-feed-focus-mode-v1')).toBe('1')
    expect(puts).toEqual([])
  })

  it('the copy changed last wins, either way', async () => {
    savePref('ytfeed:chat-names', '0')            // changed here, now
    localStorage.setItem('ytfeed:prefs-changed', JSON.stringify({ 'ytfeed:chat-names': 5000, 'ytfeed:video-panel-side': 5000 }))
    localStorage.setItem('ytfeed:video-panel-side', 'left')
    const puts = server({
      'ytfeed:chat-names': stamped('1', 4000),       // older than ours
      'ytfeed:video-panel-side': stamped('right', 6000),  // newer than ours
    })
    await restorePrefs()
    expect(localStorage.getItem('ytfeed:video-panel-side')).toBe('right')
    expect(localStorage.getItem('ytfeed:chat-names')).toBe('0')
    expect(puts.map((p) => [p.key, p.value.v])).toEqual([['ytfeed:chat-names', '0']])
  })

  it('settings from before this existed go up when the server has none, and give way when it has', async () => {
    localStorage.setItem('ytfeed:caption-prefs', '{"size":1.2}')
    localStorage.setItem('watch_statuses', '["watched"]')
    const puts = server({ 'watch_statuses': stamped('["unwatched"]', 0) })
    await restorePrefs()
    expect(puts.map((p) => [p.key, p.value])).toEqual([['ytfeed:caption-prefs', { v: '{"size":1.2}', t: 0 }]])
    expect(localStorage.getItem('watch_statuses')).toBe('["unwatched"]')
  })

  it('a server that can\'t answer leaves the page as it was', async () => {
    localStorage.setItem('ytfeed:danmaku', '{"on":true}')
    server({}, 401)
    await restorePrefs()
    expect(localStorage.getItem('ytfeed:danmaku')).toBe('{"on":true}')
    // Never answers, as fetch does until it's aborted.
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit = {}) => new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })))
    const done = restorePrefs(100)
    await vi.advanceTimersByTimeAsync(150)
    await done
    expect(localStorage.getItem('ytfeed:danmaku')).toBe('{"on":true}')
  })

  it('ignores what isn\'t a window setting', async () => {
    server({ 'ytfeed:something-else': stamped('x', 1), 'ytfeed:danmaku': 'not stamped' })
    await restorePrefs()
    expect(localStorage.getItem('ytfeed:something-else')).toBeNull()
    expect(localStorage.getItem('ytfeed:danmaku')).toBeNull()
  })
})
