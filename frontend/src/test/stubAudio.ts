/** WebAudio for jsdom, which has none: enough of it to see what's built, how
 *  it's wired and which gains are set. `sound.sample` is what's playing. */
import { vi } from 'vitest'

export function stubAudio() {
  const sound = { sample: 0.03 }
  const param = (value = 0) => {
    const p = { value, setTargetAtTime: (v: number) => { p.value = v } }
    return p
  }
  const node = (extra: object = {}) => ({ connect: <T,>(to: T) => to, ...extra })
  const gains: { gain: { value: number } }[] = []
  const tapped: unknown[] = []
  const ctx = {
    state: 'running' as string,
    /** What `resume` gets: a browser that refuses leaves it suspended. */
    allowed: true,
    currentTime: 0,
    destination: {},
    createMediaElementSource: (el: unknown) => { tapped.push(el); return node() },
    createGain: () => { const g = node({ gain: param(1) }) as unknown as { gain: { value: number } }; gains.push(g); return g },
    createDynamicsCompressor: () => node({
      threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
    }),
    createBiquadFilter: () => node({ type: '', frequency: param(), Q: param(), gain: param() }),
    createAnalyser: () => node({
      fftSize: 2048,
      getFloatTimeDomainData: (buf: Float32Array) => { buf.fill(sound.sample) },
    }),
    resume: vi.fn(async () => { if (ctx.allowed) ctx.state = 'running' }),
    suspend: vi.fn(async () => { ctx.state = 'suspended' }),
  }
  const ctor = vi.fn(function () { return ctx })
  vi.stubGlobal('AudioContext', ctor)
  return {
    sound, ctx, ctor, tapped,
    // In the order they're made: the levelling, then the way round it.
    get gain() { return gains[0].gain.value },
    get dry() { return gains[1].gain.value },
    get wet() { return gains[2].gain.value },
  }
}

/** A <video> playing aloud. */
export function playing(over: Record<string, unknown> = {}): HTMLVideoElement {
  const el = document.createElement('video')
  for (const [k, value] of Object.entries({ paused: false, ended: false, muted: false, volume: 1, ...over })) {
    Object.defineProperty(el, k, { value, configurable: true, writable: true })
  }
  return el
}
