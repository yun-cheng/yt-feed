/** The speed keys taken from My Browser Assistant (lib/speedKeys.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EMBED_RANGE, FILE_RANGE, HOLD_MS, badgeShown, badgeText, cleanSpeedKeys, holdKeys, nextSkip, onSpeedKeys,
  rememberSpeed, setSpeedKeys, skipSeconds, stepSpeed, toggleBadge, toggleSpeed, type RatePlayer,
} from '../lib/speedKeys'

vi.mock('../lib/prefs', () => ({
  savePref: (k: string, v: string) => localStorage.setItem(k, v),
}))

beforeEach(() => { localStorage.clear(); setSpeedKeys(undefined) })

describe('settings', () => {
  it('keeps what fits and puts the default back for what does not', () => {
    expect(cleanSpeedKeys({ prefer: 1.5, step: 9, fast: 3, slow: 'x', skips: [1, 1, 700, 30] }))
      .toEqual({ prefer: 1.5, step: 0.1, fast: 3, slow: 0.4, skips: [1, 30] })
    expect(cleanSpeedKeys(null).skips).toEqual([2, 5, 10])
  })
})

describe('A: normal speed or yours', () => {
  it('goes to your speed, then back, and remembers a speed you moved to', () => {
    expect(toggleSpeed(1, EMBED_RANGE)).toBe(1.3)
    expect(toggleSpeed(1.3, EMBED_RANGE)).toBe(1)
    rememberSpeed(1.7)
    expect(toggleSpeed(1, EMBED_RANGE)).toBe(1.7)
    expect(toggleSpeed(1.5, EMBED_RANGE)).toBe(1)
    expect(toggleSpeed(1, EMBED_RANGE)).toBe(1.5)
  })

  it('stays inside what the player can play', () => {
    setSpeedKeys({ prefer: 3, step: 0.1, fast: 2, slow: 0.4, skips: [10] })
    expect(toggleSpeed(1, EMBED_RANGE)).toBe(2)
    expect(toggleSpeed(1, FILE_RANGE)).toBe(3)
  })
})

describe('S / D: a step', () => {
  it('moves along the step, landing on it from between', () => {
    expect(stepSpeed(1, 1, EMBED_RANGE)).toBe(1.1)
    expect(stepSpeed(1.1, 1, EMBED_RANGE)).toBe(1.2)
    expect(stepSpeed(1.25, 1, EMBED_RANGE)).toBe(1.3)
    expect(stepSpeed(1.25, -1, EMBED_RANGE)).toBe(1.2)
    expect(stepSpeed(2, 1, EMBED_RANGE)).toBe(2)
    expect(stepSpeed(0.3, -1, EMBED_RANGE)).toBe(0.25)
  })
})

describe('E and V', () => {
  it('E steps through the lengths, round to the first, and is kept', () => {
    expect(skipSeconds()).toBe(10)
    expect(nextSkip()).toBe(2)
    expect(nextSkip()).toBe(5)
    expect(localStorage.getItem('ytfeed:skip-step')).toBe('5')
    expect(badgeText(1)).toBe('1x/5')
    expect(badgeText(1.25)).toBe('1.25x/5')
  })

  it('V keeps the badge up or not, and every key tells it', () => {
    const heard = vi.fn()
    const off = onSpeedKeys(heard)
    expect(badgeShown()).toBe(true)
    toggleBadge()
    expect(badgeShown()).toBe(false)
    nextSkip()
    expect(heard).toHaveBeenCalledTimes(2)
    off()
  })
})

describe('Z / X: tap to skip, hold for slow motion or fast-forward', () => {
  let p: RatePlayer & { at: number; speed: number }
  beforeEach(() => {
    vi.useFakeTimers()
    p = { at: 100, speed: 1.3, range: EMBED_RANGE,
      rate: () => p.speed, setRate: (r) => { p.speed = r }, seekBy: (s) => { p.at += s } }
  })
  afterEach(() => vi.useRealTimers())

  it('a tap skips by the length in use, either way', () => {
    const keys = holdKeys(() => p)
    keys.down(1); vi.advanceTimersByTime(100); keys.up(1)
    expect([p.at, p.speed]).toEqual([110, 1.3])
    nextSkip()  // 2 s
    keys.down(-1); keys.up(-1)
    expect(p.at).toBe(108)
  })

  it('held, it plays fast or slow until let go, then as before, without skipping', () => {
    const keys = holdKeys(() => p)
    keys.down(1); vi.advanceTimersByTime(HOLD_MS + 1)
    expect(p.speed).toBe(2)
    keys.up(1)
    expect([p.at, p.speed]).toEqual([100, 1.3])
    keys.down(-1); vi.advanceTimersByTime(HOLD_MS + 1)
    expect(p.speed).toBe(0.4)
    keys.cancel()
    expect([p.at, p.speed]).toEqual([100, 1.3])
  })
})
