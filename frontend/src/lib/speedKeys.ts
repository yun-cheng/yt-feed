/**
 * The speed keys, after the browser extension My Browser Assistant: `a` flips
 * between normal speed and yours, `s`/`d` nudge the speed, `z`/`x` skip back
 * and forward (held, slow motion and fast-forward), `e` changes how far they
 * skip, and `v` keeps a badge with the speed on the video.
 *
 * The numbers are the `speed_keys` setting, installed at startup by
 * DefaultsLoader and again when Settings saves. Which skip length is in use,
 * and whether the badge stays up, are window settings that follow you between
 * Macs (lib/prefs.ts), as the extension kept them.
 *
 * Both players use this: the watch page (YouTube's player, which takes any
 * speed from 0.25× to 2×) and a video played from disk (any speed the setting
 * allows). Each passes its own limits.
 */
import { savePref } from './prefs'

export type SpeedKeys = {
  /** What `a` goes to from normal speed, before you've chosen another. */
  prefer: number
  /** How far `s`/`d` move the speed. */
  step: number
  /** Holding `x`. */
  fast: number
  /** Holding `z`. */
  slow: number
  /** What `e` steps through; `z`/`x` skip by the one in use. */
  skips: number[]
}

export const DEFAULT_SPEED_KEYS: SpeedKeys = { prefer: 1.3, step: 0.1, fast: 2, slow: 0.4, skips: [2, 5, 10] }

// What a stored setting may hold; the server checks the same (app_settings.py).
export const LIMITS = {
  prefer: [0.1, 5], step: [0.05, 1], fast: [1, 5], slow: [0.1, 1], skip: [0.5, 600],
} as const
export const MAX_SKIPS = 5

/** How long a key is held before it counts as holding rather than a tap. */
export const HOLD_MS = 250

export type Range = { min: number; max: number }
/** YouTube's player: anything above 2× plays at 2×. */
export const EMBED_RANGE: Range = { min: 0.25, max: 2 }
/** A video played from its file: the speed menu's own bounds. */
export const FILE_RANGE: Range = { min: 0.1, max: 5 }

const within = (n: unknown, [lo, hi]: readonly [number, number]) =>
  typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi

/** A stored value as usable settings: each part that doesn't fit is the default. */
export function cleanSpeedKeys(value: unknown): SpeedKeys {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const pick = (k: 'prefer' | 'step' | 'fast' | 'slow') =>
    (within(v[k], LIMITS[k]) ? round(v[k] as number) : DEFAULT_SPEED_KEYS[k])
  const skips = Array.isArray(v.skips)
    ? [...new Set(v.skips.filter((s) => within(s, LIMITS.skip)).map((s) => round(s as number)))].slice(0, MAX_SKIPS)
    : []
  return {
    prefer: pick('prefer'), step: pick('step'), fast: pick('fast'), slow: pick('slow'),
    skips: skips.length ? skips : DEFAULT_SPEED_KEYS.skips,
  }
}

let config = DEFAULT_SPEED_KEYS
export function setSpeedKeys(value: unknown) { config = cleanSpeedKeys(value); yours = null }
export function speedKeys(): SpeedKeys { return config }

function round(n: number): number { return Math.round(n * 100) / 100 }
const near = (a: number, b: number) => Math.abs(a - b) < 0.001
const clamp = (n: number, r: Range) => Math.min(r.max, Math.max(r.min, n))

// ── `a`: normal speed, or yours ──

// The last speed other than normal you chose by key, this visit. `a` goes back
// to it, so it's whatever you were watching at, not only the setting.
let yours: number | null = null

export function rememberSpeed(rate: number) { if (!near(rate, 1)) yours = round(rate) }

/** Where `a` goes from `rate`. */
export function toggleSpeed(rate: number, range: Range): number {
  if (!near(rate, 1)) { rememberSpeed(rate); return 1 }
  return clamp(yours ?? config.prefer, range)
}

/** `s` (-1) or `d` (1): one step, on the step's grid, so 1.25 then `d` is 1.3. */
export function stepSpeed(rate: number, dir: 1 | -1, range: Range): number {
  const { step } = config
  const onGrid = Math.round(rate / step) * step
  const next = near(onGrid, rate) ? rate + dir * step : (dir > 0 ? Math.ceil(rate / step) : Math.floor(rate / step)) * step
  return round(clamp(next, range))
}

// ── `e`: how far `z`/`x` skip ──

const SKIP_PREF = 'ytfeed:skip-step'
const BADGE_PREF = 'ytfeed:speed-badge'

function stored(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

/** The skip length in use: the one you chose last, if it's still in the list. */
export function skipSeconds(): number {
  const chosen = Number(stored(SKIP_PREF))
  return config.skips.find((s) => near(s, chosen)) ?? config.skips[config.skips.length - 1]
}

/** Use this skip length (the control bar's menu). */
export function setSkip(seconds: number) {
  savePref(SKIP_PREF, String(seconds))
  announce()
}

/** `e`: the next length in the list, round to the first. */
export function nextSkip(): number {
  const list = config.skips
  const i = list.findIndex((s) => near(s, skipSeconds()))
  const next = list[(i + 1) % list.length]
  setSkip(next)
  return next
}

// ── `v`: the badge ──

export function badgeShown(): boolean { return stored(BADGE_PREF) !== '0' }

/** Keep the badge up (true), or show it only while the speed or skip
 *  length changes (false). V flips it; the speed menu sets it. */
export function setBadgeShown(on: boolean) {
  savePref(BADGE_PREF, on ? '1' : '0')
  announce()
}

export function toggleBadge() { setBadgeShown(!badgeShown()) }

/** Where the badge sits: its top-left corner, as a fraction of the video's
 *  width and height, so it stays put in fullscreen and at any size. */
export type BadgePos = { x: number; y: number }
const POS_PREF = 'ytfeed:speed-badge-pos'
export const DEFAULT_BADGE_POS: BadgePos = { x: 0.01, y: 0.02 }

export function badgePosition(): BadgePos {
  try {
    const p = JSON.parse(stored(POS_PREF) || 'null')
    if (within(p?.x, [0, 1]) && within(p?.y, [0, 1])) return { x: p.x, y: p.y }
  } catch { /* the default */ }
  return DEFAULT_BADGE_POS
}

export function saveBadgePosition(p: BadgePos) {
  savePref(POS_PREF, JSON.stringify({ x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 }))
}

// The badge listens: any key here shows it, for a moment if it isn't kept up.
// A key that set a speed says which: YouTube's player reports a new speed
// back a moment after it's set, and the badge shouldn't show the old one
// meanwhile.
const listeners = new Set<(rate?: number) => void>()
export function onSpeedKeys(cb: (rate?: number) => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}
export function announce(rate?: number) { listeners.forEach((cb) => cb(rate)) }

// ── `z`/`x`: tap to skip, hold for slow motion or fast-forward ──

export type RatePlayer = {
  rate: () => number
  setRate: (r: number) => void
  seekBy: (seconds: number) => void
  range: Range
}

/**
 * One per player. `down` on the key's first press (not its repeats), `up` on
 * its release. A key let go within HOLD_MS skips; one held longer plays at the
 * hold speed until it's let go, then at the speed from before.
 */
export function holdKeys(player: () => RatePlayer | null) {
  let held: { dir: 1 | -1; timer: number; before: number | null } | null = null

  const finish = (skip: boolean) => {
    if (!held) return
    const { dir, timer, before } = held
    held = null
    window.clearTimeout(timer)
    const p = player()
    if (!p) return
    if (before !== null) p.setRate(before)
    else if (skip) p.seekBy(dir * skipSeconds())
    announce(before ?? undefined)
  }

  return {
    down(dir: 1 | -1) {
      finish(false)
      const timer = window.setTimeout(() => {
        const p = player()
        if (!held || !p) return
        held.before = p.rate()
        const to = clamp(dir > 0 ? config.fast : config.slow, p.range)
        p.setRate(to)
        announce(to)
      }, HOLD_MS)
      held = { dir, timer, before: null }
    },
    up(dir: 1 | -1) { if (held?.dir === dir) finish(true) },
    /** Let go of whatever is held, as a release would (the window lost focus). */
    cancel() { finish(false) },
  }
}

/** The badge's text, as short as it can be: speed, then how far `z`/`x`
 *  skip, in seconds. `1.5x/2`. */
export function badgeText(rate: number): string {
  return `${round(rate)}x/${skipSeconds()}`
}
