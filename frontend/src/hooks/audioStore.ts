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
 */
import { useSyncExternalStore } from 'react'
import { savePref } from '../lib/prefs'

const KEY = 'yt-feed-audio-v1' as const

/** The grain of the volume: the sliders step by it and every set snaps to it. */
export const VOLUME_STEP = 5

/** Where volume starts before you've set one, and where unmuting at 0 goes. */
export const DEFAULT_VOLUME = 50

function snap(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v / VOLUME_STEP) * VOLUME_STEP))
}

function loadState(): { volume: number; balanced: boolean } {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const p = JSON.parse(raw)
      return {
        volume: typeof p.volume === 'number' ? snap(p.volume) : DEFAULT_VOLUME,
        balanced: Boolean(p.balanced),
      }
    }
  } catch { /* ignore malformed storage */ }
  return { volume: DEFAULT_VOLUME, balanced: false }
}

let state = loadState()
const listeners = new Set<() => void>()
const balancedListeners = new Set<() => void>()

function emit() { listeners.forEach((l) => l()) }
function emitBalanced() { balancedListeners.forEach((l) => l()) }
function persist() {
  const payload = state.balanced ? { volume: state.volume, balanced: true } : { volume: state.volume }
  savePref(KEY, JSON.stringify(payload))
}

// Keep tabs in sync on volume / balanced-volume changes.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) {
      const prev = state
      state = loadState()
      if (state.volume !== prev.volume) emit()
      if (state.balanced !== prev.balanced) emitBalanced()
    }
  })
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => { listeners.delete(l) }
}
function getSnapshot(): number { return state.volume }

function subscribeBalanced(l: () => void) {
  balancedListeners.add(l)
  return () => { balancedListeners.delete(l) }
}
function getBalancedSnapshot(): boolean { return state.balanced }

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

/** React hook: whether real-time Balanced Volume loudness leveling is enabled. */
export function useBalancedVolume(): boolean {
  return useSyncExternalStore(subscribeBalanced, getBalancedSnapshot, getBalancedSnapshot)
}

export function setBalancedVolume(on: boolean) {
  const next = Boolean(on)
  if (state.balanced === next) return
  state = { ...state, balanced: next }
  persist(); emitBalanced()
}
