import { useCallback, useEffect, useState } from 'react'
import type { RefObject } from 'react'
import { getMinQualityPref, setMinQualityPref } from '../lib/quality'
import type { MinQualityPref } from '../lib/quality'

const ALLOWED_EMBED_ORIGINS = new Set([
  'https://www.youtube.com',
  'https://www.youtube-nocookie.com',
])

// Shared store for the persisted Auto minimum floor so changing it in one
// player immediately updates any other open player in the same window.
const minListeners = new Set<() => void>()
let cachedMin: MinQualityPref | null = null

function readMin(): MinQualityPref {
  if (cachedMin === null) cachedMin = getMinQualityPref()
  return cachedMin
}

export function updateMinQualityPref(next: MinQualityPref): void {
  cachedMin = next
  setMinQualityPref(next)
  minListeners.forEach((fn) => fn())
}

/** Reset module-level cache (for unit tests). */
export function _resetMinQualityCache(): void {
  cachedMin = null
}

export type RemoteQualityState = {
  /** True once `embed-quality.js` answers inside the YouTube iframe. */
  available: boolean
  /** Available quality tiers reported by YouTube (highest to lowest). */
  levels: string[]
  /** Current quality tier reported by YouTube (e.g. 'hd2160', 'hd1080'). */
  current: string | null
  /** Actual `<video>.videoHeight` inside the embed (0 until playing). */
  videoHeight: number
  /** 'auto' lets YouTube ABR scale up to max (respecting `min`); 'fixed' locks one tier. */
  mode: 'auto' | 'fixed'
  /** Locked tier when `mode === 'fixed'`. */
  lockedLevel: string | null
  /** Persisted minimum floor used in Auto mode ('auto' = no floor). */
  minQuality: MinQualityPref
  /** Non-null when Auto with a floor temporarily stepped down during rapid seeks or stall. */
  tempDowngraded: 'seek' | 'stall' | null
  /** Pick 'auto' (using current min floor) or lock a specific quality tier for this video. */
  selectQuality: (choice: 'auto' | string) => void
  /** Change the persisted Auto minimum floor (and switch this video to Auto). */
  selectMinQuality: (min: MinQualityPref) => void
}

type QualityReply = {
  __ytFeed?: string
  op?: string
  ready?: boolean
  levels?: unknown
  current?: unknown
  videoHeight?: unknown
  tempDowngraded?: unknown
}

/**
 * Control embedded YouTube resolution through `embed-quality.js` (MAIN world)
 * over postMessage. Falls back cleanly (`available: false`) in plain browsers
 * without the Mac app or Chrome extension.
 */
export function useRemoteQuality(
  hostRef: RefObject<HTMLElement | null>,
  resetKey?: string,
  enabled = true,
): RemoteQualityState {
  const [available, setAvailable] = useState(false)
  const [levels, setLevels] = useState<string[]>([])
  const [current, setCurrent] = useState<string | null>(null)
  const [videoHeight, setVideoHeight] = useState(0)
  const [mode, setMode] = useState<'auto' | 'fixed'>('auto')
  const [lockedLevel, setLockedLevel] = useState<string | null>(null)
  const [minQuality, setMinQuality] = useState<MinQualityPref>(readMin)
  const [tempDowngraded, setTempDowngraded] = useState<'seek' | 'stall' | null>(null)

  useEffect(() => {
    const sync = () => setMinQuality(readMin())
    minListeners.add(sync)
    return () => { minListeners.delete(sync) }
  }, [])

  const send = useCallback((msg: Record<string, unknown>) => {
    if (!enabled) return false
    const frame = hostRef.current?.querySelector('iframe')
    if (!frame?.contentWindow) return false
    let origin: string
    try {
      origin = new URL(frame.src).origin
    } catch {
      return false
    }
    if (!ALLOWED_EMBED_ORIGINS.has(origin)) return false
    frame.contentWindow.postMessage({ __ytFeed: 'quality', ...msg }, origin)
    return true
  }, [hostRef, enabled])

  // Reset per-video state when switching videos (keep persisted minQuality).
  useEffect(() => {
    setAvailable(false)
    setLevels([])
    setCurrent(null)
    setVideoHeight(0)
    setMode('auto')
    setLockedLevel(null)
    setTempDowngraded(null)
  }, [resetKey, enabled])

  useEffect(() => {
    if (!enabled) return
    const onMessage = (e: MessageEvent) => {
      if (!ALLOWED_EMBED_ORIGINS.has(e.origin)) return
      const frameWindow = hostRef.current?.querySelector('iframe')?.contentWindow
      if (!frameWindow || e.source !== frameWindow) return
      const d = e.data as QualityReply | null
      if (!d || d.__ytFeed !== 'quality' || d.op !== 'state') return
      if (d.ready) setAvailable(true)
      if (Array.isArray(d.levels)) {
        const clean = d.levels.filter((x): x is string => typeof x === 'string')
        setLevels(clean)
      }
      if (typeof d.current === 'string') setCurrent(d.current)
      else if (d.current === null) setCurrent(null)
      if (typeof d.videoHeight === 'number') setVideoHeight(d.videoHeight)
      setTempDowngraded(d.tempDowngraded === 'seek' || d.tempDowngraded === 'stall' ? d.tempDowngraded : null)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [hostRef, enabled])

  // Handshake: ping until the MAIN-world embed script answers (at most 10 tries).
  useEffect(() => {
    if (!enabled || available) return
    let tries = 1
    send({ op: 'ping' })
    const id = window.setInterval(() => {
      if (++tries > 10) { window.clearInterval(id); return }
      send({ op: 'ping' })
    }, 400)
    return () => window.clearInterval(id)
  }, [enabled, available, resetKey, send])

  // Apply the active quality preference as soon as the bridge is ready or
  // whenever mode / lockedLevel / minQuality changes.
  useEffect(() => {
    if (!enabled || !available) return
    if (mode === 'fixed' && lockedLevel) {
      send({ op: 'set', mode: 'fixed', level: lockedLevel, min: minQuality })
    } else {
      send({ op: 'set', mode: 'auto', min: minQuality })
    }
  }, [enabled, available, mode, lockedLevel, minQuality, send])

  const selectQuality = useCallback((choice: 'auto' | string) => {
    if (choice === 'auto') {
      setMode('auto')
      setLockedLevel(null)
    } else {
      setMode('fixed')
      setLockedLevel(choice)
    }
  }, [])

  const selectMinQuality = useCallback((next: MinQualityPref) => {
    updateMinQualityPref(next)
    setMode('auto')
    setLockedLevel(null)
  }, [])

  return {
    available,
    levels,
    current,
    videoHeight,
    mode,
    lockedLevel,
    minQuality,
    tempDowngraded,
    selectQuality,
    selectMinQuality,
  }
}
