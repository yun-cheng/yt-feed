import { renderHook, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { playing, stubAudio } from './stubAudio'
import type { Balance } from '../hooks/audioStore'

type Mod = typeof import('../hooks/balancedVolume')
let mod: Mod

// The context and the graphs belong to the page, so each case gets a fresh one.
beforeEach(async () => { vi.resetModules(); mod = await import('../hooks/balancedVolume') })

const db = (x: number) => 20 * Math.log10(x)

describe('followLevel', () => {
  /** Play `seconds` of a level (dB); what's heard at the end of it, in dB. */
  function player() {
    const l = mod.freshLevel()
    return (level: number, seconds: number) => {
      for (let i = 0; i < seconds * 10; i++) mod.followLevel(l, 10 ** (level / 10), 0.1)
      return level + db(l.gain)
    }
  }

  it('brings quiet and loud videos to the same level', () => {
    const heard = [-34, -28, -20, -10].map((level) => player()(level, 10))
    expect(Math.max(...heard) - Math.min(...heard)).toBeLessThan(0.5)
  })

  it('holds through a pause, so the room isn’t lifted between two sentences', () => {
    const play = player()
    const before = play(-30, 10) + 30
    expect(play(-48, 1.5) + 48).toBeCloseTo(before)
  })

  it('takes a drop that lasts as the new level', () => {
    const play = player()
    const loud = play(-10, 10)
    expect(play(-29, 6)).toBeCloseTo(loud, 0)
  })

  it('comes down on something loud within a second', () => {
    const play = player()
    const quiet = play(-30, 10)
    expect(play(-10, 1)).toBeLessThan(quiet + 1.5)
  })

  it('leaves silence alone', () => {
    const play = player()
    play(-20, 10)
    const gain = play(-20, 1) + 20
    expect(play(-70, 20) + 70).toBeCloseTo(gain)
  })
})

describe('levelFor', () => {
  it('brings any video to the same loudness, within what it may turn it', () => {
    for (const lufs of [-31, -25, -14, -7]) expect(lufs + db(mod.levelFor(lufs))).toBeCloseTo(-14)
    expect(db(mod.levelFor(-60))).toBeCloseTo(18, 0)
    expect(db(mod.levelFor(10))).toBeCloseTo(-12, 0)
  })
})

describe('learnLevel', () => {
  /** Play `seconds` of a level (LUFS); the gain at the end of it, in dB. */
  function player() {
    const l = mod.freshLearned()
    return (lufs: number, seconds: number) => {
      for (let i = 0; i < seconds * 10; i++) mod.learnLevel(l, 10 ** ((lufs - 3) / 10), 0.1)
      return db(l.gain)
    }
  }

  it('finds the level of a steady video by itself', () => {
    for (const lufs of [-24, -18, -9]) expect(player()(lufs, 10)).toBeCloseTo(-14 - lufs, 0)
  })

  it('keeps soft and loud passages as far apart as they were', () => {
    const play = player()
    play(-16, 60)
    const loud = play(-12, 10)
    expect(Math.abs(play(-30, 20) - loud)).toBeLessThan(1)
  })

  it('comes down at once when something loud follows a soft opening, and stays down', () => {
    const play = player()
    expect(play(-34, 20)).toBeCloseTo(12, 0)
    const after = play(-10, 1)
    expect(-10 + after).toBeLessThan(-5)
    expect(play(-34, 10)).toBeLessThan(after + 0.5)
  })
})

describe('useFileBalance', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  function use(el: HTMLVideoElement, balance: Balance = 'voices', lufs: number | null = null) {
    const ref = { current: el }
    return renderHook((p) => mod.useFileBalance(ref, 'a', p.balance, p.lufs), { initialProps: { balance, lufs } })
  }
  const run = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  it('lifts a quiet video, whatever the slider is at', async () => {
    const audio = stubAudio()
    audio.sound.sample = 0.03
    use(playing())
    await run(10_000)
    const full = audio.gain
    expect(full).toBeGreaterThan(3)
    expect([audio.dry, audio.wet]).toEqual([0, 1])

    vi.resetModules(); mod = await import('../hooks/balancedVolume')
    const half = stubAudio()
    half.sound.sample = 0.015  // the element's volume comes before the graph
    use(playing({ volume: 0.5 }))
    await run(10_000)
    expect(half.gain).toBeCloseTo(full, 1)
  })

  it('gives a measured video one gain, whatever is playing', async () => {
    const audio = stubAudio()
    use(playing(), 'video', -20)
    for (const sample of [0.3, 0.003, 0.05]) {
      audio.sound.sample = sample
      await run(3000)
      expect(db(audio.gain)).toBeCloseTo(6)
      expect(audio.dry).toBe(0)
    }
  })

  it('turns a loud video down without the compressor', async () => {
    const audio = stubAudio()
    use(playing(), 'video', -8)
    await run(1000)
    expect(db(audio.dry)).toBeCloseTo(-6)
    expect(audio.wet).toBe(0)
  })

  it('goes round the levelling and the compressor when it’s turned off', async () => {
    const audio = stubAudio()
    const { rerender } = use(playing())
    await run(1000)
    rerender({ balance: 'off', lufs: null })
    await run(200)
    expect([audio.dry, audio.wet]).toEqual([1, 0])
  })

  it('leaves the sound alone while it’s off, muted or paused', async () => {
    const { ctor } = stubAudio()
    use(playing(), 'off')
    use(playing({ muted: true }))
    use(playing({ paused: true }))
    await run(3000)
    expect(ctor).not.toHaveBeenCalled()
  })

  it('takes the sound only once the browser lets the context run', async () => {
    const { ctx, tapped } = stubAudio()
    ctx.state = 'suspended'
    ctx.allowed = false
    use(playing())
    await run(3000)
    expect(tapped).toEqual([])
    ctx.allowed = true
    await run(1500)
    expect(tapped).toHaveLength(1)
  })

  it('lets the audio device go while paused, and takes it back to play', async () => {
    const { ctx } = stubAudio()
    const el = playing()
    document.body.appendChild(el)
    use(el)
    await run(1000)
    Object.defineProperty(el, 'paused', { value: true, configurable: true })
    await run(6000)
    expect(ctx.state).toBe('suspended')
    el.dispatchEvent(new Event('play'))
    await run(0)
    expect(ctx.state).toBe('running')
  })
})

describe('useFileLoudness', () => {
  const answer = (lufs: number | null) => vi.fn(async () => new Response(JSON.stringify({ lufs })))
  afterEach(() => { vi.unstubAllGlobals() })

  it('asks for a file on the backend’s disk, once it’s wanted', async () => {
    const fetch = answer(-21.5)
    vi.stubGlobal('fetch', fetch)
    const { result, rerender } = renderHook((p) => mod.useFileLoudness(p.src, p.wanted), {
      initialProps: { src: '/api/local/videos/abc/file', wanted: false },
    })
    expect(fetch).not.toHaveBeenCalled()
    rerender({ src: '/api/local/videos/abc/file', wanted: true })
    await waitFor(() => expect(result.current).toBe(-21.5))
    expect(String((fetch.mock.calls as unknown[][])[0][0])).toBe('/api/local/videos/abc/loudness')
    // The next file isn't as loud as this one until that's been said of it too.
    rerender({ src: '/api/downloads/vid12345678/file', wanted: true })
    expect(result.current).toBeNull()
  })

  it('has nothing to ask about a stream', () => {
    const fetch = answer(-20)
    vi.stubGlobal('fetch', fetch)
    renderHook(() => mod.useFileLoudness('/api/feed/stream/abc/media/137', true))
    expect(fetch).not.toHaveBeenCalled()
  })
})
