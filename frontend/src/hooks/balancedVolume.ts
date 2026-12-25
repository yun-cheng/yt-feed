/**
 * BALANCED VOLUME: quiet videos come up and loud ones come down, so moving to
 * the next one doesn't mean reaching for the volume. Two ways (`Balance`):
 *
 *   video   One gain for the whole video, from how loud it is overall, so its own
 *           soft and loud parts keep their difference: music, above all. The
 *           figure is YouTube's for its videos and the backend's for files; with
 *           neither (a broadcast) it's learned as the video plays.
 *   voices  The gain follows the sound as it goes, evening out the inside too.
 *
 * A file we serve is levelled here, on its own element. An embedded YouTube
 * player's sound is out of a page's reach, so `extension/embed-boost.js` does
 * the same thing inside the frame and this file only tells it to. The numbers
 * and the level-following below are mirrored there: change both.
 *
 *   source ─┬─> dry ────────────────────────────> speakers   (off, or turned down)
 *           ├─> gain ─> compressor ─> wet ──────> speakers   (turned up, or voices)
 *           └─> ear (weighting) ─> analyser                  (measuring)
 *
 * The compressor evens out voices. For a whole video it only catches peaks, and
 * only when it's turned up: turned down there's nothing to catch.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { apiFetch } from '../lib/api'
import type { Balance } from './audioStore'

const TARGET_LUFS = -14       // the level everything is brought to: YouTube's own
const TARGET = 0.13           // the same, as the ear below hears it
const MIN_GAIN = 0.25         // -12 dB
const MAX_GAIN = 8            // +18 dB: a recording made far too quietly
const SILENCE = 1e-5          // power (-50 dB) under which it's the room, not the video
const PAUSE = 0.03            // this far under the programme (-15 dB) is a pause in it…
const PAUSE_SEC = 2           // …until it lasts this long, and is the new level
const LOUDER_SEC = 0.25       // how fast the level is followed up,
const QUIETER_SEC = 1.5       // and down
const RISE_PER_SEC = 2        // the gain at most doubles in a second
const EAR_TO_LUFS = 3         // what the ear below reads, in dB, is this far under LUFS
const HEADROOM = 8            // learning, a loud passage may stand this far over the target
const LEARN_MAX_GAIN = 4      // +12 dB: a soft opening isn't the whole piece
const LEARN_FAST_SEC = 5      // learning, the gain moves freely for this long…
const LEARN_DB_PER_SEC = 0.5  // …and then too slowly to be heard
const TICK_MS = 100
// The compressor for each: [threshold, knee, ratio, attack, release], and what
// undoes the gain it adds by itself.
const SHAPES = {
  voices: { set: [-14, 12, 4, 0.005, 0.2], trim: 1 },
  video: { set: [-3, 0, 20, 0.002, 0.25], trim: 0.821 },
} as const
const IDLE_SEC = 5            // paused this long, the audio device is let go

export type Level = { power: number; heard: number; quiet: number; gain: number }
export const freshLevel = (): Level => ({ power: 0, heard: 0, quiet: 0, gain: 1 })

/** Take in `power` (the mean square of the last moment, as the video has it)
 *  and answer with the gain to use. In silence and in pauses the gain holds, so
 *  the room between two sentences isn't lifted to the level of the talk. */
export function followLevel(l: Level, power: number, dt: number): number {
  if (power < SILENCE) return l.gain
  l.quiet = l.heard && power < l.power * PAUSE ? l.quiet + dt : 0
  if (l.quiet && l.quiet < PAUSE_SEC) return l.gain
  if (l.quiet) l.heard = l.quiet = 0
  if (!l.heard) l.power = power
  l.heard += dt
  const tau = Math.min(power > l.power ? LOUDER_SEC : QUIETER_SEC, l.heard)
  l.power += (power - l.power) * (1 - Math.exp(-dt / tau))
  const wanted = Math.max(MIN_GAIN, Math.min(MAX_GAIN, TARGET / Math.sqrt(l.power)))
  l.gain = Math.min(wanted, l.gain * RISE_PER_SEC ** dt)
  return l.gain
}

/** The gain that brings a video this loud overall to the target. */
export function levelFor(lufs: number): number {
  return Math.max(MIN_GAIN, Math.min(MAX_GAIN, 10 ** ((TARGET_LUFS - lufs) / 20)))
}

export type Learned = { bins: number[]; heard: number; now: number; loudest: number; gain: number }
export const freshLearned = (): Learned => ({ bins: Array(80).fill(0), heard: 0, now: 0, loudest: 0, gain: 1 })

/** `levelFor` a video nobody has measured, from what's been heard of it: its
 *  loudness so far, the way overall loudness is counted (quiet stretches left
 *  out). Something loud brings the gain down at once, and it stays down. */
export function learnLevel(l: Learned, power: number, dt: number): number {
  if (power < SILENCE) return l.gain
  l.heard += dt
  l.now += (power - l.now) * (1 - Math.exp(-dt / Math.min(0.4, l.heard)))
  l.loudest = Math.max(l.loudest, l.now)
  // Seconds spent at each decibel. The average is of what's within 10 dB of the
  // average of it all.
  l.bins[Math.max(0, Math.min(79, Math.round(10 * Math.log10(power)) + 70))] += dt
  const mean = (from: number) => {
    let sum = 0
    let sec = 0
    for (let i = Math.max(0, Math.ceil(from)); i < 80; i++) { sum += l.bins[i] * 10 ** ((i - 70) / 10); sec += l.bins[i] }
    return 10 * Math.log10(sum / sec)
  }
  const wanted = Math.min(LEARN_MAX_GAIN, levelFor(mean(mean(0) + 70 - 10) + EAR_TO_LUFS))
  const step = l.heard < LEARN_FAST_SEC ? RISE_PER_SEC ** dt : 10 ** (LEARN_DB_PER_SEC * dt / 20)
  const most = 10 ** ((TARGET_LUFS + HEADROOM - EAR_TO_LUFS) / 20) / Math.sqrt(l.loudest)
  l.gain = Math.min(most, Math.max(l.gain / step, Math.min(l.gain * step, wanted)))
  return l.gain
}

type Graph = {
  gain: GainNode
  dry: GainNode
  wet: GainNode
  compressor: DynamicsCompressorNode
  analyser: AnalyserNode
  samples: Float32Array<ArrayBuffer>
}

type Ctor = typeof AudioContext

function audioCtor(): Ctor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as { AudioContext?: Ctor; webkitAudioContext?: Ctor }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

/** Whether this browser can level a file we serve. */
export function balanceSupported(): boolean {
  return audioCtor() !== null
}

// One context for the page, and one graph per element. An element can be tapped
// once in its life and is heard only through its graph from then on, so neither
// belongs to the component that happened to ask first. null: it couldn't be.
let ctx: AudioContext | null = null
const graphs = new WeakMap<HTMLMediaElement, Graph | null>()

function buildGraph(ac: AudioContext, el: HTMLMediaElement): Graph | null {
  try {
    const source = ac.createMediaElementSource(el)
    const gain = ac.createGain()
    const dry = ac.createGain()
    const wet = ac.createGain()
    wet.gain.value = 0
    const compressor = ac.createDynamicsCompressor()
    source.connect(dry).connect(ac.destination)
    source.connect(gain).connect(compressor).connect(wet).connect(ac.destination)
    // Heard the way an ear does (the weighting loudness is measured with):
    // rumble counts for little, voices for more.
    const rumble = ac.createBiquadFilter()
    rumble.type = 'highpass'
    rumble.frequency.value = 38
    rumble.Q.value = 0.5
    const presence = ac.createBiquadFilter()
    presence.type = 'highshelf'
    presence.frequency.value = 1680
    presence.gain.value = 4
    const analyser = ac.createAnalyser()
    analyser.fftSize = 4096
    source.connect(rumble).connect(presence).connect(analyser)
    return { gain, dry, wet, compressor, analyser, samples: new Float32Array(new ArrayBuffer(analyser.fftSize * 4)) }
  } catch {
    return null
  }
}

function meanSquare(g: Graph): number {
  g.analyser.getFloatTimeDomainData(g.samples)
  let sum = 0
  for (const s of g.samples) sum += s * s
  return sum / g.samples.length
}

const glide = (param: AudioParam, value: number) =>
  param.setTargetAtTime(value, ctx!.currentTime, 0.05)

/** Send the sound the way `balance` takes it, `gain` louder. */
function route(g: Graph, balance: Balance, gain: number) {
  const up = balance === 'voices' || (balance === 'video' && gain > 1)
  if (up) {
    const { set, trim } = SHAPES[balance]
    const c = g.compressor
    ;[c.threshold, c.knee, c.ratio, c.attack, c.release].forEach((param, i) => { param.value = set[i] })
    glide(g.gain.gain, gain)
    glide(g.wet.gain, trim)
  } else {
    glide(g.wet.gain, 0)
  }
  glide(g.dry.gain, up ? 0 : balance === 'off' ? 1 : gain)
}

/** How loud a file of ours is overall (LUFS), asked of the backend while
 *  `wanted`. null until it answers — the first time, it has the file to read —
 *  and for what isn't a file on its disk. */
export function useFileLoudness(src: string | undefined, wanted: boolean): number | null {
  const [found, setFound] = useState<{ src: string; lufs: number | null } | null>(null)
  useEffect(() => {
    if (!wanted || !src || !/^\/api\/(local\/videos|downloads)\/[^/]+\/file$/.test(src)) return
    const controller = new AbortController()
    apiFetch(src.replace(/file$/, 'loudness'), { signal: controller.signal, quiet: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (typeof d?.lufs === 'number') setFound({ src, lufs: d.lufs }) })
      .catch(() => {})
    return () => controller.abort()
  }, [src, wanted])
  return found && found.src === src ? found.lufs : null
}

/** Balance a <video> or <audio> of ours, `lufs` loud overall if that's known. */
export function useFileBalance(
  elRef: RefObject<HTMLMediaElement | null>,
  resetKey: string | undefined,
  balance: Balance,
  lufs: number | null,
) {
  const levelRef = useRef<Level>(freshLevel())
  const learnedRef = useRef<Learned>(freshLearned())
  useEffect(() => { levelRef.current = freshLevel(); learnedRef.current = freshLearned() }, [resetKey])

  useEffect(() => {
    const Ctor = audioCtor()
    if (!Ctor) return
    let last = performance.now()
    let idle = 0
    let asked = -Infinity
    let el: HTMLMediaElement | null = null

    const tick = () => {
      const now = performance.now()
      const dt = Math.min(1, (now - last) / 1000)
      last = now
      el = elRef.current
      if (!el) return
      let g = graphs.get(el)
      if (!g && (balance === 'off' || g === null)) return
      if (el.paused || el.ended) {
        idle += dt
        if (idle > IDLE_SEC && ctx?.state === 'running') void ctx.suspend()
        return
      }
      idle = 0
      // An element is tapped only once it's playing aloud and the context runs:
      // tapped any sooner, a context the browser won't start is silence.
      if (!g && el.muted) return
      ctx ??= new Ctor()
      if (ctx.state !== 'running') {
        if (now - asked > 1000) { asked = now; void ctx.resume().catch(() => {}) }
        return
      }
      if (!g) {
        g = buildGraph(ctx, el)
        graphs.set(el, g)
        if (!g) return
      }
      if (balance === 'off') { route(g, balance, 1); return }
      if (balance === 'video' && lufs !== null) { route(g, balance, levelFor(lufs)); return }
      // The element applies its volume before the graph: divided back out, the
      // slider sets how loud the result is and the levelling never undoes it.
      const heard = !el.muted && el.volume >= 0.01
      const power = heard ? meanSquare(g) / el.volume ** 2 : 0
      route(g, balance, balance === 'voices'
        ? followLevel(levelRef.current, power, dt)
        : learnLevel(learnedRef.current, power, dt))
    }

    const id = window.setInterval(tick, TICK_MS)
    // The context may have been let go while it was paused.
    const onPlay = (e: Event) => {
      if (e.target === elRef.current && graphs.get(e.target as HTMLMediaElement)) void ctx?.resume().catch(() => {})
    }
    document.addEventListener('play', onPlay, true)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('play', onPlay, true)
      if (el && !el.isConnected && ctx?.state === 'running') void ctx.suspend()
    }
  }, [balance, lufs, elRef])
}

const EMBED_ORIGINS = new Set([
  'https://www.youtube.com',
  'https://www.youtube-nocookie.com',
])

/**
 * The same for the embedded player, asked of `embed-boost.js` in its frame.
 * `available` once that has answered: with no extension there's nothing to ask.
 *
 * It's told your `volume` because it can't tell it from the element's, which is
 * yours times however far YouTube turned a loud video down.
 */
export function useEmbedBalance(
  hostRef: RefObject<HTMLElement | null>,
  resetKey: string | undefined,
  balance: Balance,
  volume: number,
) {
  const [available, setAvailable] = useState(false)

  const send = useCallback((msg: Record<string, unknown>) => {
    const frame = hostRef.current?.querySelector('iframe')
    if (!frame?.contentWindow) return
    let origin: string
    try {
      origin = new URL(frame.src).origin
    } catch {
      return
    }
    if (!EMBED_ORIGINS.has(origin)) return
    frame.contentWindow.postMessage({ __ytFeed: 'boost', ...msg }, origin)
  }, [hostRef])

  useEffect(() => { setAvailable(false) }, [resetKey])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!EMBED_ORIGINS.has(e.origin)) return
      const frameWindow = hostRef.current?.querySelector('iframe')?.contentWindow
      if (!frameWindow || e.source !== frameWindow) return
      const d = e.data as { __ytFeed?: string; op?: string } | null
      if (d?.__ytFeed === 'boost' && d.op === 'ready') setAvailable(true)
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

  useEffect(() => {
    // `enabled` is all an extension from before there were two ways goes by.
    if (available) send({ op: 'balanced', enabled: balance !== 'off', balance, volume })
  }, [available, balance, volume, send])

  return { available }
}
