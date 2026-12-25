/**
 * Balanced volume INSIDE the embedded YouTube player (MAIN world): quiet videos
 * come up and loud ones come down.
 *
 * The app levels a file it serves itself (frontend/src/hooks/balancedVolume.ts),
 * but an embedded player's <video> lives in this cross-origin frame. This script
 * runs in the frame and takes its orders from the app over postMessage. The
 * numbers, `levelFor`, `followLevel`, `learnLevel` and `route` are mirrored from
 * that file, which explains them: change both.
 *
 * It runs in the page's own world to read how loud YouTube says the video is
 * overall. YouTube turns a loud video down to its target by itself and leaves a
 * quiet one quiet, so only the quiet ones are left to do.
 *
 * Protocol (both directions carry `__ytFeed: 'boost'`, the name of the volume
 * boost this used to be, kept so every version of the app and it still talk):
 *   app → here    {op: 'ping'}                               is anyone listening?
 *                 {op: 'balanced', enabled, balance, volume: 0-100}
 *                                       'off', 'video' or 'voices'; without
 *                                       `balance`, an older app means 'voices'
 *   here → app    {op: 'ready'}                              yes, and this browser can
 */
(() => {
  const LOCAL_APP_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/

  function isAllowedOrigin(origin) {
    if (typeof origin !== 'string' || !origin) return false
    if (LOCAL_APP_ORIGIN.test(origin)) return true
    if (!document.referrer) return false
    try {
      const originUrl = new URL(origin)
      if (originUrl.protocol !== 'https:' || originUrl.origin !== origin) return false
      return new URL(document.referrer).origin === origin
    } catch {
      return false
    }
  }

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
  const SHAPES = {
    voices: { set: [-14, 12, 4, 0.005, 0.2], trim: 1 },
    video: { set: [-3, 0, 20, 0.002, 0.25], trim: 0.821 },
  }
  const IDLE_SEC = 5            // paused this long, the audio device is let go

  const Ctx = window.AudioContext || window.webkitAudioContext
  const graphs = new WeakMap()  // <video> → its graph, or null: it couldn't be tapped
  const freshLevel = () => ({ power: 0, heard: 0, quiet: 0, gain: 1 })
  const freshLearned = () => ({ bins: Array(80).fill(0), heard: 0, now: 0, loudest: 0, gain: 1 })
  let level = freshLevel()
  let learned = freshLearned()
  let videoId = null            // the one those two are about
  let ctx = null
  let balance = 'off'
  let slider = null             // the app's volume, 0–1
  let timer = null
  let last = 0
  let idle = 0
  let asked = -Infinity

  function followLevel(l, power, dt) {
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

  function levelFor(lufs) {
    return Math.max(MIN_GAIN, Math.min(MAX_GAIN, 10 ** ((TARGET_LUFS - lufs) / 20)))
  }

  function learnLevel(l, power, dt) {
    if (power < SILENCE) return l.gain
    l.heard += dt
    l.now += (power - l.now) * (1 - Math.exp(-dt / Math.min(0.4, l.heard)))
    l.loudest = Math.max(l.loudest, l.now)
    l.bins[Math.max(0, Math.min(79, Math.round(10 * Math.log10(power)) + 70))] += dt
    const mean = (from) => {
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

  /** What YouTube's player says is playing: which video, whether it's an ad in
   *  front of it, and how loud the video comes out of the player (LUFS, null if
   *  it doesn't say: a broadcast). */
  function playing() {
    const mp = document.getElementById('movie_player')
    const ad = Boolean(mp && mp.classList.contains('ad-showing'))
    try {
      const r = mp.getPlayerResponse()
      const over = r.playerConfig.audioConfig.loudnessDb
      return { ad, id: r.videoDetails.videoId, lufs: typeof over === 'number' ? TARGET_LUFS + Math.min(0, over) : null }
    } catch {
      return { ad, id: null, lufs: null }
    }
  }

  function buildGraph(el) {
    try {
      const source = ctx.createMediaElementSource(el)
      const gain = ctx.createGain()
      const dry = ctx.createGain()
      const wet = ctx.createGain()
      wet.gain.value = 0
      const compressor = ctx.createDynamicsCompressor()
      source.connect(dry).connect(ctx.destination)
      source.connect(gain).connect(compressor).connect(wet).connect(ctx.destination)
      const rumble = ctx.createBiquadFilter()
      rumble.type = 'highpass'
      rumble.frequency.value = 38
      rumble.Q.value = 0.5
      const presence = ctx.createBiquadFilter()
      presence.type = 'highshelf'
      presence.frequency.value = 1680
      presence.gain.value = 4
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 4096
      source.connect(rumble).connect(presence).connect(analyser)
      return { gain, dry, wet, compressor, analyser, samples: new Float32Array(analyser.fftSize) }
    } catch {
      return null
    }
  }

  function meanSquare(g) {
    g.analyser.getFloatTimeDomainData(g.samples)
    let sum = 0
    for (const s of g.samples) sum += s * s
    return sum / g.samples.length
  }

  const glide = (param, value) => param.setTargetAtTime(value, ctx.currentTime, 0.05)

  function route(g, how, gain) {
    const up = how === 'voices' || (how === 'video' && gain > 1)
    if (up) {
      const { set, trim } = SHAPES[how]
      const c = g.compressor
      ;[c.threshold, c.knee, c.ratio, c.attack, c.release].forEach((param, i) => { param.value = set[i] })
      glide(g.gain.gain, gain)
      glide(g.wet.gain, trim)
    } else {
      glide(g.wet.gain, 0)
    }
    glide(g.dry.gain, up ? 0 : how === 'off' ? 1 : gain)
  }

  function tick() {
    const time = performance.now()
    const dt = Math.min(1, (time - last) / 1000)
    last = time
    const el = document.querySelector('video')
    if (!el) return
    let g = graphs.get(el)
    if (!g && (balance === 'off' || g === null)) return
    if (el.paused || el.ended) {
      idle += dt
      if (idle > IDLE_SEC && ctx && ctx.state === 'running') void ctx.suspend()
      return
    }
    idle = 0
    // Tapped, the player is heard only through the graph. So it's tapped once
    // it's playing aloud and the context runs: any sooner, a context the
    // browser won't start is silence.
    if (!g && el.muted) return
    if (!ctx) ctx = new Ctx()
    if (ctx.state !== 'running') {
      if (time - asked > 1000) { asked = time; void ctx.resume().catch(() => {}) }
      return
    }
    if (!g) {
      g = buildGraph(el)
      graphs.set(el, g)
      if (!g) return
    }
    if (balance === 'off') { route(g, balance, 1); return }
    const now = playing()
    if (now.id !== videoId) {
      videoId = now.id
      level = freshLevel()
      learned = freshLearned()
    }
    if (balance === 'video') {
      // The figure is the video's, not the ad's: turned up for a quiet video,
      // the ad in front of it would blare.
      if (now.ad) { route(g, balance, 1); return }
      if (now.lufs !== null) { route(g, balance, levelFor(now.lufs)); return }
    }
    // The element's volume is the slider times YouTube's own turning-down of a
    // loud video. Only the slider is divided out: that turning-down is part of
    // what you hear, and dividing it out too would do it twice.
    const volume = slider ?? el.volume
    const power = !el.muted && volume >= 0.01 ? meanSquare(g) / volume ** 2 : 0
    route(g, balance, balance === 'voices' ? followLevel(level, power, dt) : learnLevel(learned, power, dt))
  }

  // The context may have been let go while it was paused.
  document.addEventListener('play', (e) => {
    if (graphs.get(e.target)) void ctx.resume().catch(() => {})
  }, true)

  window.addEventListener('message', (e) => {
    const d = e.data
    if (!d || d.__ytFeed !== 'boost' || e.source !== window.parent) return
    if (!isAllowedOrigin(e.origin) || !Ctx) return

    if (d.op === 'ping') {
      window.parent.postMessage({ __ytFeed: 'boost', op: 'ready' }, e.origin)
    } else if (d.op === 'balanced') {
      balance = !d.enabled ? 'off' : d.balance === 'video' ? 'video' : 'voices'
      if (typeof d.volume === 'number') slider = Math.max(0, Math.min(1, d.volume / 100))
      if (balance !== 'off' && timer === null) {
        last = performance.now()
        timer = window.setInterval(tick, TICK_MS)
      }
    }
  })
})()
