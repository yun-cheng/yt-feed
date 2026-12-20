/**
 * Tests for `extension/embed-quality.js` (MAIN-world YouTube resolution controller).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

type Listener = (e: Event) => void
let trackedListeners: Array<[string, Listener, boolean | AddEventListenerOptions | undefined]> = []
const realAdd = window.addEventListener.bind(window)
const realRemove = window.removeEventListener.bind(window)

function setReferrer(value: string) {
  Object.defineProperty(document, 'referrer', { value, configurable: true })
}

function makeMockPlayer(levels: string[] = ['hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny', 'auto']) {
  const listeners = new Map<string, Array<(arg?: unknown) => void>>()
  let current = 'medium'
  let state = 1
  const setPlaybackQualityRange = vi.fn((lo: string, hi: string) => {
    current = hi === 'auto' ? 'medium' : hi
  })
  const setPlaybackQuality = vi.fn((q: string) => { current = q })

  const el = document.createElement('div')
  el.id = 'movie_player'
  Object.assign(el, {
    getAvailableQualityLevels: vi.fn(() => levels),
    getPlaybackQuality: vi.fn(() => current),
    getPlayerState: vi.fn(() => state),
    setPlaybackQualityRange,
    setPlaybackQuality,
    addEventListener: vi.fn((ev: string, fn: (arg?: unknown) => void) => {
      const list = listeners.get(ev) || []
      list.push(fn)
      listeners.set(ev, list)
    }),
  })
  document.body.appendChild(el)

  const video = document.createElement('video')
  Object.defineProperty(video, 'videoHeight', { value: 1080, configurable: true, writable: true })
  Object.defineProperty(video, 'paused', { value: false, configurable: true, writable: true })
  Object.defineProperty(video, 'seeking', { value: false, configurable: true, writable: true })
  el.appendChild(video)

  return {
    el,
    video,
    setPlaybackQualityRange,
    setPlaybackQuality,
    setCurrent: (q: string) => { current = q },
    setState: (s: number) => { state = s },
    emit: (ev: string, arg?: unknown) => { (listeners.get(ev) || []).forEach((fn) => fn(arg)) },
  }
}

describe('embed-quality', () => {
  let parentPost: ReturnType<typeof vi.fn>
  let fakeParent: Window

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    document.body.innerHTML = ''
    setReferrer('')
    trackedListeners = []
    vi.spyOn(window, 'addEventListener').mockImplementation((type, fn, opts) => {
      trackedListeners.push([type, fn as Listener, opts])
      return realAdd(type, fn, opts)
    })

    parentPost = vi.fn()
    fakeParent = { postMessage: parentPost } as unknown as Window
    Object.defineProperty(window, 'parent', { value: fakeParent, configurable: true })

    // @ts-expect-error — plain JS extension script with no .d.ts
    await import('../../../extension/embed-quality.js')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    for (const [type, fn, opts] of trackedListeners) realRemove(type, fn, opts)
    trackedListeners = []
    document.body.innerHTML = ''
  })

  function send(data: unknown, origin = 'http://localhost:5173', source: unknown = fakeParent) {
    window.dispatchEvent(new MessageEvent('message', { data, origin, source: source as MessageEventSource }))
  }

  it('answers ping with available levels and current resolution for localhost', () => {
    makeMockPlayer()
    send({ __ytFeed: 'quality', op: 'ping' })
    expect(parentPost).toHaveBeenCalledWith(
      expect.objectContaining({
        __ytFeed: 'quality',
        op: 'state',
        ready: true,
        levels: ['hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny'],
        current: 'medium',
        videoHeight: 1080,
      }),
      'http://localhost:5173',
    )
  })

  it('rejects untrusted origins and accepts HTTPS origin matching document.referrer', () => {
    makeMockPlayer()
    send({ __ytFeed: 'quality', op: 'ping' }, 'https://evil.example')
    expect(parentPost).not.toHaveBeenCalled()

    setReferrer('https://yt.home.example/watch/abc')
    send({ __ytFeed: 'quality', op: 'ping' }, 'https://yt.home.example')
    expect(parentPost).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'state', ready: true }),
      'https://yt.home.example',
    )
  })

  it('pins both bounds in fixed mode and clamps unavailable tiers', () => {
    const mp = makeMockPlayer(['hd1080', 'hd720', 'large', 'medium'])
    send({ __ytFeed: 'quality', op: 'set', mode: 'fixed', level: 'hd720' })
    expect(mp.setPlaybackQualityRange).toHaveBeenCalledWith('hd720', 'hd720')

    mp.setPlaybackQualityRange.mockClear()
    send({ __ytFeed: 'quality', op: 'set', mode: 'fixed', level: 'hd2160' })
    expect(mp.setPlaybackQualityRange).toHaveBeenCalledWith('hd1080', 'hd1080')
  })

  it('sets native ABR range [min, highest] in Auto mode with minimum floor', () => {
    const mp = makeMockPlayer(['hd2160', 'hd1440', 'hd1080', 'hd720', 'large'])
    send({ __ytFeed: 'quality', op: 'set', mode: 'auto', min: 'hd1080' })
    // Briefly nudges ceiling to flush lower-res buffer, then reopens [hd1080, hd2160].
    expect(mp.setPlaybackQualityRange).toHaveBeenCalledWith('hd2160', 'hd2160')
    vi.advanceTimersByTime(350)
    expect(mp.setPlaybackQualityRange).toHaveBeenLastCalledWith('hd1080', 'hd2160')
  })

  it('clamps Auto minimum floor down to video max when video tops out below floor', () => {
    const mp = makeMockPlayer(['hd720', 'large', 'medium'])
    send({ __ytFeed: 'quality', op: 'set', mode: 'auto', min: 'hd1080' })
    expect(mp.setPlaybackQualityRange).toHaveBeenCalledWith('hd720', 'hd720')
  })

  it('resets to auto/auto when Auto has no minimum floor', () => {
    const mp = makeMockPlayer()
    send({ __ytFeed: 'quality', op: 'set', mode: 'auto', min: 'auto' })
    expect(mp.setPlaybackQualityRange).toHaveBeenCalledWith('auto', 'auto')
  })

  it('leaves MSE untouched during rapid seeking and gently nudges back to 4K if YouTube ABR stepped down', () => {
    const mp = makeMockPlayer(['hd2160', 'hd1440', 'hd1080', 'hd720'])
    send({ __ytFeed: 'quality', op: 'set', mode: 'auto', min: 'hd1080' })
    vi.advanceTimersByTime(350)
    expect(mp.setPlaybackQualityRange).toHaveBeenLastCalledWith('hd1080', 'hd2160')
    mp.setPlaybackQualityRange.mockClear()

    // Rapid seeks must NOT call setPlaybackQualityRange mid-seek (which stalls MSE).
    mp.video.dispatchEvent(new Event('seeking'))
    vi.advanceTimersByTime(400)
    mp.video.dispatchEvent(new Event('seeking'))
    expect(mp.setPlaybackQualityRange).not.toHaveBeenCalled()

    // If YouTube's own ABR stepped down to 1080p, wait until playback is steady + cooldown,
    // then gently nudge back up to 4K and reopen [1080p, 4K].
    mp.setCurrent('hd1080')
    mp.emit('onPlaybackQualityChange', 'hd1080')
    vi.advanceTimersByTime(20_000)
    expect(mp.setPlaybackQualityRange).toHaveBeenCalledWith('hd2160', 'hd2160')
    vi.advanceTimersByTime(350)
    expect(mp.setPlaybackQualityRange).toHaveBeenLastCalledWith('hd1080', 'hd2160')
  })

  it('temporarily relaxes floor on sustained buffering stall and nudges back once recovered', () => {
    const mp = makeMockPlayer(['hd2160', 'hd1440', 'hd1080', 'hd720'])
    send({ __ytFeed: 'quality', op: 'set', mode: 'auto', min: 'hd1080' })
    vi.advanceTimersByTime(350)
    expect(mp.setPlaybackQualityRange).toHaveBeenLastCalledWith('hd1080', 'hd2160')

    mp.setState(3) // buffering
    mp.video.dispatchEvent(new Event('waiting'))
    vi.advanceTimersByTime(4000)
    expect(mp.setPlaybackQualityRange).toHaveBeenLastCalledWith('auto', 'hd2160')

    // Restores floor after recovery window with ceiling nudge.
    mp.setState(1)
    vi.advanceTimersByTime(15000)
    expect(mp.setPlaybackQualityRange).toHaveBeenLastCalledWith('hd2160', 'hd2160')
    vi.advanceTimersByTime(350)
    expect(mp.setPlaybackQualityRange).toHaveBeenLastCalledWith('hd1080', 'hd2160')
  })

  it('lists and switches multi-language audio tracks dynamically regardless of minified key name', () => {
    const mp = makeMockPlayer()
    const rawTracks = [
      { id: 't-ja-dub', Xy: { id: 'ja.3', name: 'Japanese', isDefault: false, isAutoDubbed: false } },
      { id: 't-zh-hans', Xy: { id: 'zh-Hans.3', name: 'Chinese (Simplified)', isDefault: false, isAutoDubbed: false } },
      { id: 't-zh-hant', Xy: { id: 'zh-Hant.3', name: 'Chinese (Traditional)', isDefault: false, isAutoDubbed: false } },
      { id: 't-en-orig', Xy: { id: 'en-US.4', name: 'English (US) original', isDefault: true, isAutoDubbed: false } },
      { id: 't-en-auto', Xy: { id: 'en.3', name: 'English (auto-dubbed)', isDefault: false, isAutoDubbed: true } },
    ]
    let activeTrack = rawTracks[0]
    const setAudioTrack = vi.fn((tr: typeof rawTracks[number]) => { activeTrack = tr })
    Object.assign(mp.el, {
      getAvailableAudioTracks: vi.fn(() => rawTracks),
      getAudioTrack: vi.fn(() => activeTrack),
      setAudioTrack,
    })

    send({ __ytFeed: 'audio', op: 'ping' })
    const pingReply = parentPost.mock.calls.find(([m]) => m?.__ytFeed === 'audio')?.[0]
    expect(pingReply.ready).toBe(true)
    expect(pingReply.tracks[0].id).toBe('t-en-orig') // Original sorted first
    expect(pingReply.tracks[pingReply.tracks.length - 1].isAutoDubbed).toBe(true) // auto-dub sorted last

    // Preferring 'zh' picks zh-Hant over zh-Hans
    send({ __ytFeed: 'audio', op: 'set', lang: 'zh' })
    expect(setAudioTrack).toHaveBeenLastCalledWith(rawTracks[2])

    // Preferring '' picks Original (avoiding auto-dub)
    send({ __ytFeed: 'audio', op: 'set', lang: '' })
    expect(setAudioTrack).toHaveBeenLastCalledWith(rawTracks[3])

    // Explicit trackId picks exact track
    send({ __ytFeed: 'audio', op: 'set', trackId: 't-ja-dub' })
    expect(setAudioTrack).toHaveBeenLastCalledWith(rawTracks[0])
  })
})
