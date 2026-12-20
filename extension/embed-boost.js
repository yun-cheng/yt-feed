/**
 * Volume boost & Balanced Volume (real-time loudness leveling) INSIDE the
 * embedded YouTube player.
 *
 * The app can process audio for a video it serves itself, but an embedded
 * YouTube player's <video> lives in this cross-origin iframe. This script runs
 * inside the embed frame and accepts boost & balanced-volume commands from the
 * app over postMessage.
 *
 * Protocol (both directions carry `__ytFeed: 'boost'`):
 *   app → here    {op: 'ping'}                       is anyone listening?
 *                 {op: 'set', value: 1..6, balanced?} amplify by this much
 *                 {op: 'balanced', enabled: boolean} toggle real-time loudness leveling
 *   here → app    {op: 'ready'}                      yes, and this browser can do it
 *                 {op: 'result', ok, value, balanced} what actually happened
 */
(() => {
  const LOCAL_APP_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/
  const MAX = 6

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

  // Real-time loudness leveling parameters (mirrors frontend/src/hooks/audioBoost.ts).
  const TARGET_RMS = 0.11       // ~-19 dBFS comfortable speech/video target
  const NOISE_GATE = 0.008      // ~-42 dBFS: pauses & room tone stay quiet
  const MIN_AUTO_GAIN = 0.4     // gently tame loud shouts/intros (-8 dB)
  const MAX_AUTO_GAIN = 3.0     // gently lift quiet vlogs/podcasts (+9.5 dB)
  const DUCK_ALPHA = 0.25       // fast reaction when loudness spikes
  const LIFT_ALPHA = 0.06       // smooth, pump-free lift on quiet dialogue
  const RELAX_ALPHA = 0.02      // slow drift toward 1× during silence
  const TICK_MS = 100

  const Ctx = window.AudioContext || window.webkitAudioContext
  const wired = new WeakMap()
  let graph = null  // { ctx, el, analyser, samples, autoGain, manualGain, compressor }
  let buildPromise = null
  let wantBoost = 1
  let wantBalanced = false
  let currentAuto = 1
  let levelTimer = null
  let pendingRetry = false

  const reply = (origin, msg) => window.parent.postMessage({ __ytFeed: 'boost', ...msg }, origin)

  function setSmooth(param, ctx, val) {
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(val, ctx.currentTime, 0.08)
    } else {
      param.value = val
    }
  }

  function configureCompressor(compressor, balanced) {
    if (balanced) {
      // Gentle leveling compression for steady dialogue and tamed peaks.
      compressor.threshold.value = -14
      compressor.knee.value = 12
      compressor.ratio.value = 4
      compressor.attack.value = 0.005
      compressor.release.value = 0.2
    } else {
      // Transparent peak limiter so manual boost past 100% avoids clipping.
      compressor.threshold.value = -6
      compressor.knee.value = 6
      compressor.ratio.value = 12
      compressor.attack.value = 0.003
      compressor.release.value = 0.25
    }
  }

  function stopLeveler() {
    if (levelTimer !== null) {
      window.clearInterval(levelTimer)
      levelTimer = null
    }
    currentAuto = 1
    if (graph) setSmooth(graph.autoGain.gain, graph.ctx, 1)
  }

  function startLeveler() {
    if (!graph || levelTimer !== null) return
    levelTimer = window.setInterval(() => {
      if (!graph || !wantBalanced) return
      if (graph.el.paused || graph.el.ended || graph.el.muted) return
      if (graph.ctx.state !== 'running') return
      const vol = graph.el.volume
      if (vol < 0.01) return
      graph.analyser.getFloatTimeDomainData(graph.samples)
      let sum = 0
      for (let i = 0; i < graph.samples.length; i++) {
        const s = graph.samples[i]
        sum += s * s
      }
      // MediaElementAudioSourceNode outputs audio already scaled by el.volume;
      // divide it back out so Balanced Volume levels the video's true loudness
      // without ever fighting your volume slider.
      const rawRms = Math.sqrt(sum / graph.samples.length) / vol
      if (rawRms < NOISE_GATE) {
        currentAuto += (1 - currentAuto) * RELAX_ALPHA
      } else {
        const desired = Math.max(MIN_AUTO_GAIN, Math.min(MAX_AUTO_GAIN, TARGET_RMS / rawRms))
        const alpha = desired < currentAuto ? DUCK_ALPHA : LIFT_ALPHA
        currentAuto += (desired - currentAuto) * alpha
      }
      setSmooth(graph.autoGain.gain, graph.ctx, currentAuto)
    }, TICK_MS)
  }

  /** Route this frame's player through the WebAudio graph, once. */
  async function build() {
    if (graph) return graph
    if (buildPromise) return buildPromise
    buildPromise = (async () => {
      const el = document.querySelector('video')
      if (!el || !Ctx) return null
      const existing = wired.get(el)
      if (existing) return existing
      const ctx = new Ctx()
      try {
        await ctx.resume()
      } catch {
        /* fall through to the state check */
      }
      if (ctx.state !== 'running') {
        void ctx.close().catch(() => {})
        return null
      }
      const source = ctx.createMediaElementSource(el)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      const samples = new Float32Array(analyser.fftSize)
      const autoGain = ctx.createGain()
      const manualGain = ctx.createGain()
      const compressor = ctx.createDynamicsCompressor()
      configureCompressor(compressor, wantBalanced)
      source.connect(analyser)
      source.connect(autoGain).connect(manualGain).connect(compressor).connect(ctx.destination)
      el.addEventListener('play', () => { void ctx.resume().catch(() => {}) })
      const created = { ctx, el, analyser, samples, autoGain, manualGain, compressor }
      wired.set(el, created)
      return created
    })()
    try {
      return await buildPromise
    } finally {
      buildPromise = null
    }
  }

  function applyState() {
    if (!graph) return
    void graph.ctx.resume().catch(() => {})
    graph.manualGain.gain.value = wantBoost
    configureCompressor(graph.compressor, wantBalanced)
    if (wantBalanced) startLeveler()
    else stopLeveler()
  }

  function scheduleRetry() {
    if (pendingRetry) return
    pendingRetry = true
    const el = document.querySelector('video')
    const onTrigger = () => {
      if (el) el.removeEventListener('play', onTrigger)
      window.removeEventListener('pointerdown', onTrigger, true)
      window.removeEventListener('keydown', onTrigger, true)
      void retry()
    }
    const retry = async () => {
      pendingRetry = false
      if (graph || (!wantBalanced && wantBoost <= 1)) return
      graph = await build()
      if (graph) {
        applyState()
      } else if (wantBalanced || wantBoost > 1) {
        scheduleRetry()
      }
    }
    if (el) el.addEventListener('play', onTrigger, { once: true })
    window.addEventListener('pointerdown', onTrigger, { once: true, capture: true })
    window.addEventListener('keydown', onTrigger, { once: true, capture: true })
  }

  window.addEventListener('message', async (e) => {
    const d = e.data
    if (!d || d.__ytFeed !== 'boost' || e.source !== window.parent) return
    if (!isAllowedOrigin(e.origin)) return

    if (d.op === 'ping') {
      if (Ctx) reply(e.origin, { op: 'ready' })
      return
    }

    if (d.op === 'balanced') {
      wantBalanced = Boolean(d.enabled)
      if (!graph) {
        if (!wantBalanced && wantBoost <= 1) {
          reply(e.origin, { op: 'result', ok: true, value: wantBoost, balanced: false })
          return
        }
        graph = await build()
        if (!graph) {
          // Autoplay policy may block AudioContext until playback starts; retry on play.
          scheduleRetry()
          reply(e.origin, { op: 'result', ok: true, value: wantBoost, balanced: wantBalanced })
          return
        }
      }
      applyState()
      reply(e.origin, { op: 'result', ok: true, value: wantBoost, balanced: wantBalanced })
      return
    }

    if (d.op !== 'set') return

    const nextBoost = Math.max(1, Math.min(MAX, Number(d.value) || 1))
    const nextBalanced = typeof d.balanced === 'boolean' ? d.balanced : wantBalanced
    if (!graph) {
      if (nextBoost === 1 && !nextBalanced) {
        wantBoost = 1
        wantBalanced = false
        reply(e.origin, { op: 'result', ok: true, value: 1, balanced: false })
        return
      }
      graph = await build()
      if (!graph) {
        reply(e.origin, { op: 'result', ok: false, value: wantBoost, balanced: wantBalanced })
        return
      }
    }
    wantBoost = nextBoost
    wantBalanced = nextBalanced
    applyState()
    reply(e.origin, { op: 'result', ok: true, value: wantBoost, balanced: wantBalanced })
  })
})()
