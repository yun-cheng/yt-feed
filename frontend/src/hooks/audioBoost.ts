/**
 * PER-VIDEO amplification (past 100%) and real-time BALANCED VOLUME (loudness
 * leveling) for both local <video> playback and embedded YouTube players.
 *
 * The graph is built LAZILY — only once manual boost rises above 1× or
 * Balanced Volume is turned on — so untouched playback stays on the browser's
 * native audio path.
 *
 * Signal chain:
 *   source ─┬─> analyser (pre-gain RMS loudness measurement)
 *           └─> autoGain (Balanced Volume AGC) ─> manualGain (boost) ─> compressor ─> destination
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

/** Maximum manual boost multiplier supported by the audio graph (3.5× = 350% on
 *  the unified volume bar; embed-boost.js clamps up to 6×). */
export const MAX_BOOST = 3.5
/** Manual boost step size in multiples (0.25× = 25% per unified slider step). */
export const BOOST_STEP = 0.25

// Real-time loudness leveling parameters (mirrored in extension/embed-boost.js).
const TARGET_RMS = 0.11       // ~-19 dBFS comfortable speech/video loudness
const NOISE_GATE = 0.008      // ~-42 dBFS: pauses & silence never get hiss
const MIN_AUTO_GAIN = 0.4     // gently duck loud shouts/intros (-8 dB)
const MAX_AUTO_GAIN = 3.0     // gently lift quiet vlogs/podcasts (+9.5 dB)
const DUCK_ALPHA = 0.25       // fast ducking on loud spikes
const LIFT_ALPHA = 0.06       // smooth, pump-free lift on quiet speech
const RELAX_ALPHA = 0.02      // slow drift back to 1× in silence
const TICK_MS = 100

type Ctor = typeof AudioContext

function audioCtor(): Ctor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as { AudioContext?: Ctor; webkitAudioContext?: Ctor }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

/** Whether this browser can run WebAudio processing. */
export function boostSupported(): boolean {
  return audioCtor() !== null
}

type Graph = {
  ctx: AudioContext
  autoGain: GainNode
  manualGain: GainNode
  compressor: DynamicsCompressorNode
  analyser: AnalyserNode | null
  samples: Float32Array<ArrayBuffer> | null
}

function setSmooth(param: AudioParam, ctx: AudioContext, value: number) {
  if (typeof param.setTargetAtTime === 'function' && typeof ctx.currentTime === 'number') {
    param.setTargetAtTime(value, ctx.currentTime, 0.08)
  } else {
    param.value = value
  }
}

function configureCompressor(c: DynamicsCompressorNode, balanced: boolean) {
  if (balanced) {
    c.threshold.value = -14
    c.knee.value = 12
    c.ratio.value = 4
    c.attack.value = 0.005
    c.release.value = 0.2
  } else {
    c.threshold.value = -6
    c.knee.value = 6
    c.ratio.value = 12
    c.attack.value = 0.003
    c.release.value = 0.25
  }
}

function buildGraph(el: HTMLMediaElement, balanced: boolean): Graph | null {
  const Ctor = audioCtor()
  if (!Ctor) return null
  try {
    const ctx = new Ctor()
    const source = ctx.createMediaElementSource(el)
    const autoGain = ctx.createGain()
    const manualGain = ctx.createGain()
    const compressor = ctx.createDynamicsCompressor()
    configureCompressor(compressor, balanced)
    let analyser: AnalyserNode | null = null
    let samples: Float32Array<ArrayBuffer> | null = null
    if (typeof ctx.createAnalyser === 'function') {
      analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      samples = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
      source.connect(analyser)
    }
    source.connect(autoGain).connect(manualGain).connect(compressor).connect(ctx.destination)
    return { ctx, autoGain, manualGain, compressor, analyser, samples }
  } catch {
    return null
  }
}

/**
 * Local <video> boost + Balanced Volume. Boost resets on `resetKey` changes
 * (different video = different mix), while `balanced` follows the user's toggle.
 */
export function useBoost(
  elRef: RefObject<HTMLMediaElement | null>,
  resetKey?: string,
  balanced = false,
) {
  const [boost, setBoost] = useState(1)
  const graphRef = useRef<Graph | null>(null)
  const autoLevelRef = useRef(1)

  useEffect(() => {
    setBoost(1)
    autoLevelRef.current = 1
    const g = graphRef.current
    if (g) setSmooth(g.autoGain.gain, g.ctx, 1)
  }, [resetKey])

  // Apply manual boost to the graph whenever it exists.
  useEffect(() => {
    const g = graphRef.current
    if (g) g.manualGain.gain.value = boost
  }, [boost])

  // Build graph lazily when Balanced Volume turns on, and run the RMS leveler.
  useEffect(() => {
    const el = elRef.current
    if (balanced && el && !graphRef.current) {
      graphRef.current = buildGraph(el, true)
    }
    const g = graphRef.current
    if (!g) return
    configureCompressor(g.compressor, balanced)
    if (!balanced) {
      autoLevelRef.current = 1
      setSmooth(g.autoGain.gain, g.ctx, 1)
      return
    }
    void g.ctx.resume().catch(() => {})
    if (!g.analyser || !g.samples) return
    const { analyser, samples, autoGain, ctx } = g
    const id = window.setInterval(() => {
      const media = elRef.current
      if (!media || media.paused || media.ended || media.muted) return
      const vol = media.volume
      if (vol < 0.01) return
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
      // MediaElementAudioSourceNode applies media.volume before the graph;
      // divide it back out so leveling tracks the video's true loudness and
      // never fights your volume slider.
      const rawRms = Math.sqrt(sum / samples.length) / vol
      if (rawRms < NOISE_GATE) {
        autoLevelRef.current += (1 - autoLevelRef.current) * RELAX_ALPHA
      } else {
        const desired = Math.max(MIN_AUTO_GAIN, Math.min(MAX_AUTO_GAIN, TARGET_RMS / rawRms))
        const alpha = desired < autoLevelRef.current ? DUCK_ALPHA : LIFT_ALPHA
        autoLevelRef.current += (desired - autoLevelRef.current) * alpha
      }
      setSmooth(autoGain.gain, ctx, autoLevelRef.current)
    }, TICK_MS)
    return () => window.clearInterval(id)
  }, [balanced, elRef, resetKey])

  // Ensure suspended AudioContext resumes when playback starts.
  useEffect(() => {
    const el = elRef.current
    if (!el) return
    const resume = () => { void graphRef.current?.ctx.resume().catch(() => {}) }
    el.addEventListener('play', resume)
    return () => el.removeEventListener('play', resume)
  }, [elRef])

  useEffect(() => () => { void graphRef.current?.ctx.close().catch(() => {}) }, [])

  const apply = useCallback((next: number) => {
    const v = Math.max(1, Math.min(MAX_BOOST, Math.round(next * 100) / 100))
    const el = elRef.current
    if (!graphRef.current && el && v !== 1) {
      graphRef.current = buildGraph(el, balanced)
    }
    if (!graphRef.current && v !== 1) return
    void graphRef.current?.ctx.resume().catch(() => {})
    setBoost(v)
  }, [elRef, balanced])

  return { boost, setBoost: apply }
}

const ALLOWED_EMBED_ORIGINS = new Set([
  'https://www.youtube.com',
  'https://www.youtube-nocookie.com',
])

/**
 * Embedded YouTube boost + Balanced Volume, routed through `embed-boost.js`
 * inside the iframe over postMessage.
 */
export function useRemoteBoost(
  hostRef: RefObject<HTMLElement | null>,
  resetKey?: string,
  balanced = false,
) {
  const [boost, setBoost] = useState(1)
  const [available, setAvailable] = useState(false)

  const send = useCallback((msg: Record<string, unknown>) => {
    const frame = hostRef.current?.querySelector('iframe')
    if (!frame?.contentWindow) return false
    let origin: string
    try {
      origin = new URL(frame.src).origin
    } catch {
      return false
    }
    if (!ALLOWED_EMBED_ORIGINS.has(origin)) return false
    frame.contentWindow.postMessage({ __ytFeed: 'boost', ...msg }, origin)
    return true
  }, [hostRef])

  useEffect(() => { setBoost(1); setAvailable(false) }, [resetKey])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!ALLOWED_EMBED_ORIGINS.has(e.origin)) return
      const frameWindow = hostRef.current?.querySelector('iframe')?.contentWindow
      if (!frameWindow || e.source !== frameWindow) return
      const d = e.data as { __ytFeed?: string; op?: string; ok?: boolean; value?: number } | null
      if (!d || d.__ytFeed !== 'boost') return
      if (d.op === 'ready') setAvailable(true)
      if (d.op === 'result' && !d.ok) { setAvailable(false); setBoost(1) }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [hostRef])

  useEffect(() => {
    if (available) return
    let tries = 0
    const id = window.setInterval(() => {
      if (++tries > 10) { window.clearInterval(id); return }
      send({ op: 'ping' })
    }, 400)
    return () => window.clearInterval(id)
  }, [available, resetKey, send])

  // Sync Balanced Volume whenever the embed script is ready or the toggle changes.
  useEffect(() => {
    if (!available) return
    send({ op: 'balanced', enabled: balanced })
  }, [available, balanced, send])

  const apply = useCallback((next: number) => {
    const v = Math.max(1, Math.min(MAX_BOOST, Math.round(next * 100) / 100))
    if (!send({ op: 'set', value: v })) return
    setBoost(v)
  }, [send])

  return { boost, setBoost: apply, available }
}
