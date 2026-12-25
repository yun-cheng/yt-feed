/**
 * The extension's side of balanced volume (`extension/embed-boost.js`).
 *
 * It runs in the YouTube frame, which is the only place the player's <video> is
 * reachable, and takes its orders from the app over postMessage. Tested here
 * rather than in the extension because this is where a test runner already
 * lives.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { playing, stubAudio } from './stubAudio'
import { followLevel, freshLearned, freshLevel, learnLevel, levelFor } from '../hooks/balancedVolume'

const APP = 'http://localhost:5173'
const parent = { postMessage: vi.fn() }
const replies = () => parent.postMessage.mock.calls

let audio: ReturnType<typeof stubAudio>
/** What the script listens to, so the next case starts without the last one's. */
let undo: (() => void)[] = []

/** A frame with the script in it and `video` playing. */
async function frame(video = playing()) {
  document.body.replaceChildren(video)
  audio = stubAudio()
  vi.resetModules()
  const spies = [window, document].map((target) => {
    const add = target.addEventListener.bind(target)
    return vi.spyOn(target, 'addEventListener').mockImplementation((type: string, fn: unknown, opts?: unknown) => {
      undo.push(() => target.removeEventListener(type, fn as EventListener, opts as boolean))
      add(type, fn as EventListener, opts as boolean)
    })
  })
  // Plain JS from the extension, outside the app's own sources: there's no
  // declaration for it and there shouldn't be — it isn't a module the app links.
  // @ts-expect-error -- untyped side-effect import
  await import('../../../extension/embed-boost.js')
  spies.forEach((s) => s.mockRestore())
  return video
}

/** A message as the app sends it: from the parent frame, from the app's origin. */
function send(data: unknown, origin = APP, source: unknown = parent) {
  const e = new MessageEvent('message', { data, origin })
  Object.defineProperty(e, 'source', { value: source })
  window.dispatchEvent(e)
}
const balance = (enabled: boolean, volume?: number, balance: string | undefined = 'voices') =>
  send({ __ytFeed: 'boost', op: 'balanced', enabled, balance, volume })

/** YouTube's player, saying it's playing `id`, `over` dB louder than its target. */
function moviePlayer(id: string, over?: number) {
  const mp = document.createElement('div')
  mp.id = 'movie_player'
  const says = { id, over }
  Object.assign(mp, { getPlayerResponse: () => ({
    videoDetails: { videoId: says.id }, playerConfig: { audioConfig: { loudnessDb: says.over } },
  }) })
  document.body.append(mp)
  return { mp, says }
}
const db = (x: number) => 20 * Math.log10(x)
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms)

function setReferrer(ref: string) {
  Object.defineProperty(document, 'referrer', { value: ref, configurable: true })
}

beforeAll(() => { Object.defineProperty(window, 'parent', { value: parent, configurable: true }) })
beforeEach(() => { vi.useFakeTimers(); parent.postMessage.mockClear(); setReferrer('') })
afterEach(() => {
  undo.forEach((f) => f())
  undo = []
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('embed-boost — who it answers', () => {
  const ping = { __ytFeed: 'boost', op: 'ping' }

  it('says it is here when the app pings, to the app and nowhere else', async () => {
    await frame()
    send(ping)
    expect(replies()).toEqual([[{ __ytFeed: 'boost', op: 'ready' }, APP]])
  })

  it('answers a self-hosted app over https, when it’s the page holding the frame', async () => {
    await frame()
    setReferrer('https://feed.myhome.example/watch/jNQXAC9IVRw')
    send(ping, 'https://feed.myhome.example')
    expect(replies()).toHaveLength(1)
  })

  it('ignores other pages, other frames and messages that aren’t ours', async () => {
    await frame()
    setReferrer('https://feed.myhome.example/watch/jNQXAC9IVRw')
    send(ping, 'https://evil.example')
    send(ping, 'http://feed.myhome.example')
    send(ping, APP, { postMessage: vi.fn() })
    send({ op: 'ping' })
    send('ping')
    send(null)
    send({ __ytFeed: 'boost', op: 'balanced', enabled: true }, 'https://evil.example')
    await run(1000)
    expect(replies()).toEqual([])
    expect(audio.ctor).not.toHaveBeenCalled()
  })
})

describe('embed-boost — the levelling', () => {
  it('leaves the player alone until it’s asked', async () => {
    await frame()
    balance(false, 100)
    await run(1000)
    expect(audio.ctor).not.toHaveBeenCalled()
  })

  it('follows the level exactly as the app does for its own files', async () => {
    await frame()
    balance(true, 100)
    const level = freshLevel()
    for (const sample of [0.02, 0.4, 0.004, 0.05]) {
      audio.sound.sample = sample
      for (let i = 0; i < 40; i++) {
        await run(100)
        followLevel(level, sample ** 2, 0.1)
      }
      expect(audio.gain).toBeCloseTo(level.gain, 2)
    }
  })

  it('gives a quiet video one gain, from what YouTube says of it', async () => {
    await frame()
    const { says } = moviePlayer('quiet', -11.24)
    balance(true, 100, 'video')
    for (const sample of [0.2, 0.002, 0.05]) {
      audio.sound.sample = sample
      await run(3000)
      expect(audio.gain).toBeCloseTo(levelFor(-25.24))
      expect(audio.dry).toBe(0)
    }
    Object.assign(says, { id: 'next', over: -2 })
    await run(100)
    expect(db(audio.gain)).toBeCloseTo(2)
  })

  it('leaves a loud video as YouTube turned it down', async () => {
    await frame(playing({ volume: 0.46 }))
    moviePlayer('loud', 6.69)
    balance(true, 100, 'video')
    await run(3000)
    expect([audio.dry, audio.wet]).toEqual([1, 0])
  })

  it('doesn’t turn up the ad in front of a quiet video', async () => {
    await frame()
    const { mp } = moviePlayer('quiet', -11)
    mp.classList.add('ad-showing')
    balance(true, 100, 'video')
    await run(1000)
    expect([audio.dry, audio.wet]).toEqual([1, 0])
    mp.classList.remove('ad-showing')
    await run(200)
    expect(db(audio.gain)).toBeCloseTo(11)
  })

  it('learns the level of a broadcast exactly as the app does', async () => {
    await frame()
    moviePlayer('live')
    balance(true, 100, 'video')
    const learned = freshLearned()
    for (const sample of [0.02, 0.3, 0.004, 0.05]) {
      audio.sound.sample = sample
      for (let i = 0; i < 40; i++) {
        await run(100)
        learnLevel(learned, sample ** 2, 0.1)
      }
      expect(learned.gain > 1 ? audio.gain : audio.dry).toBeCloseTo(learned.gain, 2)
    }
  })

  it('does what an app from before the choice meant by on', async () => {
    await frame()
    moviePlayer('quiet', -11)
    send({ __ytFeed: 'boost', op: 'balanced', enabled: true, volume: 100 })
    audio.sound.sample = 0.13
    await run(5000)
    expect(audio.gain).toBeCloseTo(1, 1)
    expect([audio.dry, audio.wet]).toEqual([0, 1])
  })

  it('counts YouTube’s own turning-down of a loud video, so it isn’t done twice', async () => {
    // YouTube plays this one at 46%: 0.25 loud in the file, 0.115 as it's heard.
    await frame(playing({ volume: 0.46 }))
    audio.sound.sample = 0.115
    balance(true, 100)
    await run(8000)
    expect(audio.gain).toBeGreaterThan(1)
  })

  it('divides your own volume out, so the slider still means what it says', async () => {
    await frame(playing({ volume: 0.5 }))
    audio.sound.sample = 0.05
    balance(true, 50)
    await run(8000)
    const half = audio.gain
    undo.forEach((f) => f())
    await frame()
    audio.sound.sample = 0.1
    balance(true, 100)
    await run(8000)
    expect(half).toBeCloseTo(audio.gain, 2)
  })

  it('goes round the levelling and the compressor when it’s turned off', async () => {
    await frame()
    balance(true, 100)
    await run(500)
    expect([audio.dry, audio.wet]).toEqual([0, 1])
    balance(false, 100)
    await run(200)
    expect([audio.dry, audio.wet]).toEqual([1, 0])
  })

  it('takes the sound once, and only when the browser lets the context run', async () => {
    const video = await frame()
    audio.ctx.state = 'suspended'
    audio.ctx.allowed = false
    balance(true, 100)
    await run(3000)
    expect(audio.tapped).toEqual([])
    audio.ctx.allowed = true
    await run(3000)
    expect(audio.tapped).toEqual([video])
  })
})
