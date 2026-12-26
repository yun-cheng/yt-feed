/**
 * Global VOLUME and BALANCED VOLUME preference shared across players and
 * persisted across refreshes / Macs under `'yt-feed-audio-v1'`.
 *
 * There is intentionally NO global mute state. Previews ALWAYS start muted —
 * muted autoplay is the only kind browsers reliably allow — and unmuting is a
 * PER-VIDEO action: clicking the preview unmutes just that video.
 *
 * Volume, on the other hand, is shared and persisted: a tiny external store
 * read via useSyncExternalStore, so changing it on one preview updates them
 * all. Every value that lands here is SNAPPED to a multiple of VOLUME_STEP.
 *
 * Balance has a default, kept with the volume ('video' until you set another),
 * and a choice for one video, which lasts while this page does and gives way to
 * the default on every other video:
 *   off     the sound as it was uploaded
 *   video   one level for a whole video, so its soft and loud parts keep their
 *           difference and videos still match each other
 *   voices  evens out the sound inside a video too, for uneven talk
 */
import { useSyncExternalStore } from 'react'
import { savePref } from '../lib/prefs'

const KEY = 'yt-feed-audio-v1' as const

/** The grain of the volume: the sliders step by it and every set snaps to it. */
export const VOLUME_STEP = 5

/** Where volume starts before you've set one, and where unmuting at 0 goes. */
export const DEFAULT_VOLUME = 50

export const BALANCES = ['off', 'video', 'voices'] as const
export type Balance = (typeof BALANCES)[number]
export const DEFAULT_BALANCE: Balance = 'video'

function snap(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v / VOLUME_STEP) * VOLUME_STEP))
}

function loadState(): { volume: number; balance: Balance } {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const p = JSON.parse(raw)
      return {
        volume: typeof p.volume === 'number' ? snap(p.volume) : DEFAULT_VOLUME,
        balance: BALANCES.includes(p.balance) ? p.balance : DEFAULT_BALANCE,
      }
    }
  } catch { /* ignore malformed storage */ }
  return { volume: DEFAULT_VOLUME, balance: DEFAULT_BALANCE }
}

let state = loadState()
const listeners = new Set<() => void>()
const balanceListeners = new Set<() => void>()
/** The balance chosen for one video only. */
let once: { video: string; balance: Balance } | null = null

function emit() { listeners.forEach((l) => l()) }
function emitBalance() { balanceListeners.forEach((l) => l()) }
function persist() {
  savePref(KEY, JSON.stringify(state))
}

// Keep tabs in sync on volume / balance changes.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) {
      const prev = state
      state = loadState()
      if (state.volume !== prev.volume) emit()
      if (state.balance !== prev.balance) emitBalance()
    }
  })
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => { listeners.delete(l) }
}
function getSnapshot(): number { return state.volume }

function subscribeBalance(l: () => void) {
  balanceListeners.add(l)
  return () => { balanceListeners.delete(l) }
}
function getDefaultBalance(): Balance { return state.balance }

/** React hook: current shared volume (0–100). */
export function useVolume(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function setAudioVolume(v: number) {
  const next = snap(v)
  if (state.volume === next) return
  state = { ...state, volume: next }
  persist(); emit()
}

/** React hook: how `video`'s volume is balanced. */
export function useBalance(video: string): Balance {
  const get = () => (once?.video === video ? once.balance : state.balance)
  return useSyncExternalStore(subscribeBalance, get, get)
}

/** React hook: how a video's volume is balanced when nothing was chosen for it. */
export function useDefaultBalance(): Balance {
  return useSyncExternalStore(subscribeBalance, getDefaultBalance, getDefaultBalance)
}

/** Balance `video` this way, and only it. */
export function setBalance(video: string, balance: Balance) {
  once = balance === state.balance ? null : { video, balance }
  emitBalance()
}

/** Balance every video this way from now on. */
export function setDefaultBalance(balance: Balance) {
  once = null
  if (state.balance !== balance) {
    state = { ...state, balance }
    persist()
  }
  emitBalance()
}
