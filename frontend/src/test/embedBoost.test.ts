/**
 * The extension's side of the embed boost (`extension/embed-boost.js`).
 *
 * It runs in the YouTube frame, which is the only place the player's <video> is
 * reachable, and takes a level from the app over postMessage. Tested here rather
 * than in the extension because this is where a test runner already lives — and
 * because the interesting parts are the protocol and the refusals, both of which
 * are plain DOM.
 *
 * The script keeps ONE graph per frame, so each suite imports a fresh module
 * after removing the previous window listeners.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'

const APP = 'http://localhost:5173'

const parent = { postMessage: vi.fn() }
type GainStub = { gain: { value: number }; connect: <T>(dest: T) => T }
type CompressorStub = {
  connect: <T>(dest: T) => T
  threshold: { value: number }
  knee: { value: number }
  ratio: { value: number }
  attack: { value: number }
  release: { value: number }
}

let ctxState: 'running' | 'suspended' = 'running'
let autoGain: GainStub
let manualGain: GainStub
let compressor: CompressorStub
let analyserSample = 0.03
let connected: unknown[] = []
let built = 0
let resumeGate: Promise<void> | null = null

function stubAudio() {
  connected = []
  const makeGain = (): GainStub => ({
    gain: { value: 1 },
    connect: <T>(dest: T) => dest,
  })
  const param = () => ({ value: 0 })
  const ctx = {
    currentTime: 0,
    get state() { return ctxState },
    createAnalyser: () => ({
      fftSize: 1024,
      connect: <T>(dest: T) => dest,
      getFloatTimeDomainData: (buf: Float32Array) => {
        buf.fill(analyserSample)
      },
    }),
    createGain: () => {
      const g = makeGain()
      if (!autoGain) autoGain = g
      else manualGain = g
      return g
    },
    createDynamicsCompressor: () => {
      compressor = {
        connect: <T>(dest: T) => dest,
        threshold: param(), knee: param(), ratio: param(),
        attack: param(), release: param(),
      }
      return compressor
    },
    createMediaElementSource: (el: unknown) => {
      connected.push(el)
      return { connect: <T>(dest: T) => dest }
    },
    resume: () => resumeGate ?? Promise.resolve(),
    close: () => Promise.resolve(),
    destination: {},
  }
  // An arrow function can't be `new`ed, and that's how it's used.
  vi.stubGlobal('AudioContext', function () {
    built++
    autoGain = undefined as unknown as GainStub
    manualGain = undefined as unknown as GainStub
    return ctx
  })
}

/** Track window listeners added by embed-boost.js so fresh suites can clean up. */
const trackedWindowListeners: Array<[string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined]> = []
const origAddWindowListener = window.addEventListener.bind(window)

async function loadFreshScript() {
  for (const [type, listener, opts] of trackedWindowListeners.splice(0)) {
    window.removeEventListener(type, listener, opts)
  }
  document.body.innerHTML = ''
  const video = document.createElement('video')
  Object.defineProperty(video, 'paused', { value: false, configurable: true })
  Object.defineProperty(video, 'ended', { value: false, configurable: true })
  Object.defineProperty(video, 'muted', { value: false, configurable: true })
  Object.defineProperty(video, 'volume', { value: 1, configurable: true })
  document.body.appendChild(video)

  stubAudio()
  built = 0
  ctxState = 'running'
  resumeGate = null
  vi.resetModules()

  const spy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, opts) => {
    trackedWindowListeners.push([type, listener, opts])
    return origAddWindowListener(type, listener, opts)
  })
  try {
    // Plain JS from the extension, outside the app's own sources: there's no
    // declaration for it and there shouldn't be — it isn't a module the app links.
    // @ts-expect-error -- untyped side-effect import
    await import('../../../extension/embed-boost.js')
  } finally {
    spy.mockRestore()
  }
  return video
}

/** Dispatch a message synchronously (useful under fake timers). */
function dispatchMsg(data: unknown, origin = APP, source: unknown = parent) {
  const e = new MessageEvent('message', { data, origin })
  Object.defineProperty(e, 'source', { value: source })
  window.dispatchEvent(e)
}

/** A message as the app sends it: from the parent frame, from the app's origin. */
function send(data: unknown, origin = APP, source: unknown = parent) {
  dispatchMsg(data, origin, source)
  return new Promise((r) => setTimeout(r, 0))  // the handler awaits the context
}

const replies = () => parent.postMessage.mock.calls.map((c) => c[0])

function setReferrer(ref: string) {
  Object.defineProperty(document, 'referrer', { value: ref, configurable: true })
}

beforeAll(async () => {
  Object.defineProperty(window, 'parent', { value: parent, configurable: true })
  setReferrer('')
  await loadFreshScript()
})

afterAll(() => {
  for (const [type, listener, opts] of trackedWindowListeners.splice(0)) {
    window.removeEventListener(type, listener, opts)
  }
  setReferrer('')
})

// `built` counts constructions since the last case, not since the file began.
beforeEach(() => { parent.postMessage.mockClear(); built = 0; setReferrer('') })

describe('embed-boost — what it answers', () => {
  it('says it is here when the app pings', async () => {
    await send({ __ytFeed: 'boost', op: 'ping' })
    expect(replies()).toEqual([{ __ytFeed: 'boost', op: 'ready' }])
  })

  it('replies to the app’s origin, so the reply goes nowhere else', async () => {
    await send({ __ytFeed: 'boost', op: 'ping' })
    expect(parent.postMessage.mock.calls[0][1]).toBe(APP)
  })

  it('accepts an https origin matching document.referrer for self-hosted setups', async () => {
    setReferrer('https://feed.myhome.example/watch/jNQXAC9IVRw')
    await send({ __ytFeed: 'boost', op: 'ping' }, 'https://feed.myhome.example')
    expect(replies()).toEqual([{ __ytFeed: 'boost', op: 'ready' }])
    expect(parent.postMessage.mock.calls[0][1]).toBe('https://feed.myhome.example')
  })

  it('ignores a page that is not the app', async () => {
    setReferrer('https://feed.myhome.example/watch/jNQXAC9IVRw')
    await send({ __ytFeed: 'boost', op: 'ping' }, 'https://evil.example')
    await send({ __ytFeed: 'boost', op: 'set', value: 4 }, 'https://evil.example')
    await send({ __ytFeed: 'boost', op: 'ping' }, 'http://feed.myhome.example')
    expect(replies()).toEqual([])
  })

  it('ignores anything that is not the parent frame', async () => {
    await send({ __ytFeed: 'boost', op: 'ping' }, APP, { postMessage: vi.fn() })
    expect(replies()).toEqual([])
  })

  it('ignores messages that are not ours', async () => {
    await send({ op: 'ping' })
    await send('ping')
    await send(null)
    expect(replies()).toEqual([])
  })
})

describe('embed-boost — the gain', () => {
  it('takes no audio to leave it alone at 1×', async () => {
    await send({ __ytFeed: 'boost', op: 'set', value: 1 })
    expect(built).toBe(0)
    expect(replies()).toEqual([{ __ytFeed: 'boost', op: 'result', ok: true, value: 1, balanced: false }])
  })

  it('leaves the player untouched and keeps wantBoost at 1 when the context will not start', async () => {
    // The click that asked for this happened in the app's frame, not ours, so
    // the autoplay policy can refuse. Routing anyway would be silence.
    ctxState = 'suspended'
    await send({ __ytFeed: 'boost', op: 'set', value: 2 })
    expect(connected).toEqual([])
    expect(replies()).toEqual([{ __ytFeed: 'boost', op: 'result', ok: false, value: 1, balanced: false }])
    ctxState = 'running'
  })

  it('routes the player through distinct auto and manual gain nodes and says what it did', async () => {
    await send({ __ytFeed: 'boost', op: 'set', value: 2 })
    expect(built).toBe(1)
    expect(connected).toEqual([document.querySelector('video')])
    expect(autoGain).not.toBe(manualGain)
    expect(autoGain.gain.value).toBe(1)
    expect(manualGain.gain.value).toBe(2)
    expect(replies()).toEqual([{ __ytFeed: 'boost', op: 'result', ok: true, value: 2, balanced: false }])
  })

  it('builds once and reuses it', async () => {
    await send({ __ytFeed: 'boost', op: 'set', value: 3 })
    expect(built).toBe(0)  // nothing new; the graph from the last case still stands
    expect(manualGain.gain.value).toBe(3)
  })

  it('clamps to the range the app offers', async () => {
    await send({ __ytFeed: 'boost', op: 'set', value: 99 })
    expect(manualGain.gain.value).toBe(6)
    await send({ __ytFeed: 'boost', op: 'set', value: -5 })
    expect(manualGain.gain.value).toBe(1)
  })

  it('treats a value it cannot read as normal', async () => {
    await send({ __ytFeed: 'boost', op: 'set', value: 'loud' })
    expect(manualGain.gain.value).toBe(1)
  })

  it('levels loudness via autoGain when balanced volume is enabled and resets when disabled', async () => {
    vi.useFakeTimers()
    try {
      analyserSample = 0.03 // quiet dialogue (~-30 dBFS) -> autoGain should lift above 1
      dispatchMsg({ __ytFeed: 'boost', op: 'balanced', enabled: true })
      await Promise.resolve()
      expect(compressor.threshold.value).toBe(-14)
      expect(compressor.ratio.value).toBe(4)

      vi.advanceTimersByTime(350)
      expect(autoGain.gain.value).toBeGreaterThan(1.1)

      analyserSample = 0.5 // loud shout -> autoGain should duck below 1
      vi.advanceTimersByTime(1500)
      expect(autoGain.gain.value).toBeLessThan(0.8)

      dispatchMsg({ __ytFeed: 'boost', op: 'balanced', enabled: false })
      await Promise.resolve()
      expect(autoGain.gain.value).toBe(1)
      expect(compressor.threshold.value).toBe(-6)
      expect(compressor.ratio.value).toBe(12)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('embed-boost — retry & concurrency regressions', () => {
  it('retries building again after a failed retry attempt instead of wedging pendingRetry', async () => {
    await loadFreshScript()
    ctxState = 'suspended'

    await send({ __ytFeed: 'boost', op: 'balanced', enabled: true })
    expect(built).toBe(1)
    expect(connected).toEqual([])
    expect(replies()).toEqual([{ __ytFeed: 'boost', op: 'result', ok: true, value: 1, balanced: true }])

    // First user gesture happens while AudioContext is still blocked -> build fails.
    window.dispatchEvent(new Event('pointerdown'))
    await new Promise((r) => setTimeout(r, 0))
    expect(built).toBe(2)
    expect(connected).toEqual([])

    // Second gesture once AudioContext can run -> retry succeeds and wires the graph.
    ctxState = 'running'
    window.dispatchEvent(new Event('pointerdown'))
    await new Promise((r) => setTimeout(r, 0))
    expect(built).toBe(3)
    expect(connected).toEqual([document.querySelector('video')])
    expect(compressor.threshold.value).toBe(-14)

    // Turn balanced off to clear the interval timer.
    await send({ __ytFeed: 'boost', op: 'balanced', enabled: false })
  })

  it('guards concurrent build() calls so createMediaElementSource is called only once', async () => {
    await loadFreshScript()
    let releaseResume!: () => void
    resumeGate = new Promise<void>((resolve) => { releaseResume = resolve })

    dispatchMsg({ __ytFeed: 'boost', op: 'set', value: 2 })
    dispatchMsg({ __ytFeed: 'boost', op: 'set', value: 3 })
    await new Promise((r) => setTimeout(r, 0))
    releaseResume()
    await new Promise((r) => setTimeout(r, 0))

    expect(built).toBe(1)
    expect(connected).toHaveLength(1)
    expect(manualGain.gain.value).toBe(3)
  })
})
