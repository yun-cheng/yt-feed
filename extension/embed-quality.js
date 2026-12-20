/**
 * Video resolution control INSIDE the embedded YouTube player (MAIN world).
 *
 * YouTube's parent-side IFrame API ignores `setPlaybackQuality` and does not
 * proxy `setPlaybackQualityRange` across the iframe boundary. Running this
 * script in the embed frame's MAIN world lets the app read available quality
 * levels and drive `#movie_player.setPlaybackQualityRange(min, max)` directly.
 *
 * Modes:
 *   - 'fixed': pins both bounds to the chosen quality (clamped to available).
 *   - 'auto' with min = 'auto' (or unset): resets to YouTube's default Auto.
 *   - 'auto' with a minimum floor (e.g. 'hd1080'): sets [effectiveMin, highest]
 *     so YouTube's native DASH ABR scales up to 4K when bandwidth/device
 *     support it and stays >= min without mid-seek buffer flushes. If YouTube's
 *     ABR steps down temporarily during heavy seeking or a dip, once playback
 *     is smooth again we gently nudge the ceiling back up (with cooldown so we
 *     never oscillate on slow connections). If sustained buffering occurs, the
 *     floor temporarily relaxes to 'auto' so playback never freezes.
 *
 * Protocol (both directions carry `__ytFeed: 'quality'`):
 *   app -> here   {op: 'ping'}
 *                 {op: 'set', mode: 'auto' | 'fixed', level?, min?}
 *   here -> app   {op: 'state', ready: true, levels, current, videoHeight,
 *                  mode, level, min, tempDowngraded}
 */
(() => {
  const LOCAL_APP_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/
  // Highest to lowest YouTube quality tier order.
  const TIER_ORDER = ['highres', 'hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny']
  const KNOWN_TIERS = new Set(TIER_ORDER)

  // Adaptive recovery timings when Auto has a minimum floor.
  const UPGRADE_STABLE_MS = 5000
  const UPGRADE_COOLDOWN_MS = 20000
  const STALL_TRIGGER_MS = 4000
  const STALL_RECOVER_MS = 15000
  // Brief ceiling nudge so YouTube upgrades out of already-buffered lower-res
  // segments, then immediately reopens [lo, hi] for native ABR.
  const NUDGE_MS = 350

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

  function getPlayer() {
    const mp = document.getElementById('movie_player') || document.querySelector('.html5-video-player')
    if (!mp || typeof mp.setPlaybackQualityRange !== 'function') return null
    return mp
  }

  function getAvailableLevels(mp) {
    if (!mp || typeof mp.getAvailableQualityLevels !== 'function') return []
    const raw = mp.getAvailableQualityLevels()
    if (!Array.isArray(raw)) return []
    const seen = new Set()
    const out = []
    for (const q of raw) {
      if (typeof q === 'string' && KNOWN_TIERS.has(q) && !seen.has(q)) {
        seen.add(q)
        out.push(q)
      }
    }
    out.sort((a, b) => TIER_ORDER.indexOf(a) - TIER_ORDER.indexOf(b))
    return out
  }

  /** Clamp a requested tier into the video's available tiers.
   *  If the requested tier exists, return it. Otherwise pick the highest
   *  available tier below it (or the lowest available if all are higher). */
  function clampTier(wanted, levels) {
    if (!levels.length) return wanted
    if (levels.includes(wanted)) return wanted
    const idx = TIER_ORDER.indexOf(wanted)
    if (idx < 0) return levels[0]
    for (const q of levels) {
      if (TIER_ORDER.indexOf(q) >= idx) return q
    }
    return levels[levels.length - 1]
  }

  let appOrigin = null
  let desired = null // { mode: 'auto' | 'fixed', level: string | null, min: string }
  let appliedKey = ''
  let tempMode = null // null | 'stall'
  let lastUpgradeNudgeAt = 0
  let upgradeTimer = null
  let stallCheckTimer = null
  let stallRecoverTimer = null
  let nudgeTimer = null
  let retryTimer = null
  let wiredPlayer = null
  let wiredVideo = null

  // ── Audio track switching (multi-language dubs & original audio) ────
  let audioDesired = null // { trackId?: string, lang?: string }
  let audioAppliedKey = ''
  let audioRetryTimer = null

  function audioTrackMeta(tr) {
    if (!tr || typeof tr !== 'object') return null
    for (const val of Object.values(tr)) {
      if (val && typeof val === 'object' && typeof val.name === 'string' && typeof val.id === 'string' && 'isDefault' in val) {
        return val
      }
    }
    return null
  }

  function normalizeAudioTrack(tr) {
    const meta = audioTrackMeta(tr)
    if (!meta || typeof tr.id !== 'string') return null
    const lang = (meta.id.split('.')[0] || '').trim()
    const isAutoDubbed = Boolean(meta.isAutoDubbed)
    const isOriginal = /\.4$/.test(meta.id) || /\boriginal\b/i.test(meta.name) || (Boolean(meta.isDefault) && !isAutoDubbed)
    return {
      raw: tr,
      id: tr.id,
      lang,
      name: meta.name,
      isDefault: Boolean(meta.isDefault),
      isOriginal,
      isAutoDubbed,
    }
  }

  function getAudioTracks(mp) {
    if (!mp || typeof mp.getAvailableAudioTracks !== 'function') return []
    const raw = mp.getAvailableAudioTracks()
    if (!Array.isArray(raw)) return []
    const list = []
    const seen = new Set()
    for (const tr of raw) {
      const n = normalizeAudioTrack(tr)
      if (!n || seen.has(n.id)) continue
      seen.add(n.id)
      list.push(n)
    }
    // Order: Original first, then human dubs alphabetically, then auto-dubs alphabetically.
    list.sort((a, b) => {
      if (a.isOriginal !== b.isOriginal) return a.isOriginal ? -1 : 1
      if (a.isAutoDubbed !== b.isAutoDubbed) return a.isAutoDubbed ? 1 : -1
      return a.name.localeCompare(b.name)
    })
    return list
  }

  function pickAudioTrack(tracks, pref) {
    if (!tracks.length) return null
    if (pref.trackId) {
      return tracks.find((tr) => tr.id === pref.trackId) || null
    }
    const want = String(pref.lang || '').toLowerCase()
    const pickOriginal = () =>
      tracks.find((tr) => tr.isOriginal && !tr.isAutoDubbed)
      || tracks.find((tr) => tr.isDefault && !tr.isAutoDubbed)
      || tracks.find((tr) => !tr.isAutoDubbed)
      || tracks[0]

    if (!want) return pickOriginal()

    const matches = tracks.filter((tr) => {
      const lc = tr.lang.toLowerCase()
      return lc === want || lc.startsWith(`${want}-`)
    })
    if (!matches.length) return pickOriginal()
    // Rank matches: exact/Traditional Chinese preferred for 'zh', non-auto-dubbed before auto-dubbed, original before dub.
    matches.sort((a, b) => {
      if (a.isAutoDubbed !== b.isAutoDubbed) return a.isAutoDubbed ? 1 : -1
      if (want === 'zh') {
        const aHant = /hant|tw|hk/i.test(a.lang)
        const bHant = /hant|tw|hk/i.test(b.lang)
        if (aHant !== bHant) return aHant ? -1 : 1
      }
      if (a.isOriginal !== b.isOriginal) return a.isOriginal ? -1 : 1
      return 0
    })
    return matches[0]
  }

  function sendAudioState(origin) {
    const target = origin || appOrigin
    if (!target) return
    const mp = getPlayer()
    const tracks = getAudioTracks(mp)
    const curRaw = mp && typeof mp.getAudioTrack === 'function' ? mp.getAudioTrack() : null
    const currentId = curRaw && typeof curRaw.id === 'string' ? curRaw.id : null
    window.parent.postMessage({
      __ytFeed: 'audio',
      op: 'state',
      ready: true,
      tracks: tracks.map(({ id, lang, name, isDefault, isOriginal, isAutoDubbed }) => ({
        id, lang, name, isDefault, isOriginal, isAutoDubbed,
      })),
      currentId,
    }, target)
  }

  function applyAudioDesired(force) {
    const mp = getPlayer()
    if (!mp || !audioDesired || typeof mp.setAudioTrack !== 'function') {
      scheduleAudioRetry()
      return false
    }
    wireObservers(mp)
    const tracks = getAudioTracks(mp)
    if (!tracks.length) {
      scheduleAudioRetry()
      return false
    }
    const chosen = pickAudioTrack(tracks, audioDesired)
    if (!chosen) return true
    const key = `${audioDesired.trackId || ''}:${audioDesired.lang || ''}:${chosen.id}`
    if (!force && key === audioAppliedKey) return true
    const curRaw = typeof mp.getAudioTrack === 'function' ? mp.getAudioTrack() : null
    if (curRaw && curRaw.id === chosen.id) {
      audioAppliedKey = key
      return true
    }
    try {
      mp.setAudioTrack(chosen.raw)
      audioAppliedKey = key
      return true
    } catch {
      return false
    }
  }

  function scheduleAudioRetry() {
    if (audioRetryTimer !== null || !audioDesired) return
    let tries = 0
    audioRetryTimer = window.setInterval(() => {
      tries++
      const ok = applyAudioDesired(false)
      if (ok) {
        sendAudioState()
        window.clearInterval(audioRetryTimer)
        audioRetryTimer = null
      } else if (tries >= 25) {
        window.clearInterval(audioRetryTimer)
        audioRetryTimer = null
      }
    }, 300)
  }

  function clearNudgeTimer() {
    if (nudgeTimer !== null) {
      window.clearTimeout(nudgeTimer)
      nudgeTimer = null
    }
  }

  function clearUpgradeTimer() {
    if (upgradeTimer !== null) {
      window.clearTimeout(upgradeTimer)
      upgradeTimer = null
    }
  }

  function clearAdaptiveTimers() {
    clearNudgeTimer()
    clearUpgradeTimer()
    if (stallCheckTimer !== null) {
      window.clearTimeout(stallCheckTimer)
      stallCheckTimer = null
    }
    if (stallRecoverTimer !== null) {
      window.clearTimeout(stallRecoverTimer)
      stallRecoverTimer = null
    }
  }

  function sendState(origin) {
    const target = origin || appOrigin
    if (!target) return
    const mp = getPlayer()
    const vid = document.querySelector('video')
    const levels = getAvailableLevels(mp)
    const current = mp && typeof mp.getPlaybackQuality === 'function' ? (mp.getPlaybackQuality() || null) : null
    window.parent.postMessage({
      __ytFeed: 'quality',
      op: 'state',
      ready: true,
      levels,
      current,
      videoHeight: vid ? (vid.videoHeight || 0) : 0,
      mode: desired?.mode || 'auto',
      level: desired?.level || null,
      min: desired?.min || 'auto',
      tempDowngraded: tempMode,
    }, target)
  }

  function computeRange(levels) {
    if (!desired) return null
    if (desired.mode === 'fixed' && desired.level) {
      const target = clampTier(desired.level, levels)
      return [target, target]
    }
    const min = desired.min || 'auto'
    if (min === 'auto' || !KNOWN_TIERS.has(min)) {
      return ['auto', 'auto']
    }
    if (!levels.length) return null // wait until YouTube reports available tiers
    const hi = levels[0]
    const lo = clampTier(min, levels)
    if (tempMode === 'stall') {
      // Temporarily relax the floor during sustained buffering, keep ceiling open.
      return ['auto', hi]
    }
    return [lo, hi]
  }

  function applyDesired(force, { nudge = false } = {}) {
    const mp = getPlayer()
    if (!mp || !desired) {
      scheduleStartupRetry()
      return false
    }
    wireObservers(mp)
    const levels = getAvailableLevels(mp)
    const range = computeRange(levels)
    if (!range) {
      scheduleStartupRetry()
      return false
    }
    const [lo, hi] = range
    const key = `${lo}:${hi}:${levels.join(',')}`
    if (!force && key === appliedKey) return true
    clearNudgeTimer()
    try {
      if (nudge && lo !== hi && hi !== 'auto') {
        lastUpgradeNudgeAt = Date.now()
        mp.setPlaybackQualityRange(hi, hi)
        appliedKey = key
        nudgeTimer = window.setTimeout(() => {
          nudgeTimer = null
          const curMp = getPlayer()
          if (!curMp || !desired || tempMode !== null) return
          const curRange = computeRange(getAvailableLevels(curMp))
          if (!curRange) return
          try {
            curMp.setPlaybackQualityRange(curRange[0], curRange[1])
          } catch { /* ignore */ }
        }, NUDGE_MS)
        return true
      }
      mp.setPlaybackQualityRange(lo, hi)
      if (lo === hi && lo !== 'auto' && desired.mode === 'fixed' && typeof mp.setPlaybackQuality === 'function') {
        mp.setPlaybackQuality(lo)
      }
      appliedKey = key
      return true
    } catch {
      return false
    }
  }

  function scheduleStartupRetry() {
    if (retryTimer !== null || !desired) return
    let tries = 0
    retryTimer = window.setInterval(() => {
      tries++
      const ok = applyDesired(false, { nudge: desired?.mode === 'auto' && desired?.min !== 'auto' })
      if (ok) {
        sendState()
        window.clearInterval(retryTimer)
        retryTimer = null
      } else if (tries >= 25) {
        window.clearInterval(retryTimer)
        retryTimer = null
      }
    }, 300)
  }

  /** If YouTube's native ABR stepped down below the top tier while Auto min is
   *  active, schedule a single gentle upgrade nudge once playback has been
   *  steady (no seeks, no buffering) for UPGRADE_STABLE_MS. */
  function maybeScheduleUpgrade() {
    clearUpgradeTimer()
    if (!desired || desired.mode !== 'auto' || tempMode !== null) return
    const min = desired.min || 'auto'
    if (min === 'auto' || !KNOWN_TIERS.has(min)) return
    const mp = getPlayer()
    if (!mp) return
    const levels = getAvailableLevels(mp)
    if (levels.length < 2) return
    const hi = levels[0]
    const cur = typeof mp.getPlaybackQuality === 'function' ? mp.getPlaybackQuality() : null
    if (!cur || cur === hi || TIER_ORDER.indexOf(cur) <= TIER_ORDER.indexOf(hi)) return
    const now = Date.now()
    const waitMs = Math.max(UPGRADE_STABLE_MS, (lastUpgradeNudgeAt + UPGRADE_COOLDOWN_MS) - now)
    upgradeTimer = window.setTimeout(() => {
      upgradeTimer = null
      const curMp = getPlayer()
      const vid = document.querySelector('video')
      if (!curMp || !desired || desired.mode !== 'auto' || tempMode !== null) return
      const state = typeof curMp.getPlayerState === 'function' ? curMp.getPlayerState() : -1
      if (state !== 1 || (vid && (vid.paused || vid.seeking))) return
      const curLevels = getAvailableLevels(curMp)
      if (curLevels.length < 2) return
      const curQ = typeof curMp.getPlaybackQuality === 'function' ? curMp.getPlaybackQuality() : null
      if (curQ && curQ !== curLevels[0]) {
        applyDesired(true, { nudge: true })
        sendState()
      }
    }, waitMs)
  }

  function onVideoSeeking() {
    // Do NOT flush YouTube's MSE buffer mid-seek; just defer any pending upgrade nudge.
    clearUpgradeTimer()
  }

  function onVideoPlaying() {
    if (stallCheckTimer !== null) {
      window.clearTimeout(stallCheckTimer)
      stallCheckTimer = null
    }
    maybeScheduleUpgrade()
  }

  function onVideoWaiting() {
    clearUpgradeTimer()
    if (!desired || desired.mode !== 'auto' || !desired.min || desired.min === 'auto') return
    if (tempMode === 'stall' || stallCheckTimer !== null) return
    stallCheckTimer = window.setTimeout(() => {
      stallCheckTimer = null
      const mp = getPlayer()
      const state = mp && typeof mp.getPlayerState === 'function' ? mp.getPlayerState() : -1
      const vid = document.querySelector('video')
      // Only relax if genuinely still buffering (state 3) and not paused.
      if (state === 3 && (!vid || !vid.paused)) {
        tempMode = 'stall'
        applyDesired(true)
        sendState()
        if (stallRecoverTimer !== null) window.clearTimeout(stallRecoverTimer)
        stallRecoverTimer = window.setTimeout(() => {
          stallRecoverTimer = null
          if (tempMode === 'stall') {
            tempMode = null
            applyDesired(true, { nudge: true })
            sendState()
          }
        }, STALL_RECOVER_MS)
      }
    }, STALL_TRIGGER_MS)
  }

  function wireObservers(mp) {
    if (mp && mp !== wiredPlayer && typeof mp.addEventListener === 'function') {
      wiredPlayer = mp
      try {
        mp.addEventListener('onPlaybackQualityChange', () => {
          sendState()
          maybeScheduleUpgrade()
        })
        mp.addEventListener('onStateChange', (state) => {
          if (state === 1 || state === 5) {
            if (desired) applyDesired(false, { nudge: desired.mode === 'auto' && desired.min !== 'auto' })
            if (audioDesired) applyAudioDesired(false)
            sendState()
            sendAudioState()
            if (state === 1) maybeScheduleUpgrade()
          }
        })
      } catch { /* ignore */ }
    }
    const vid = document.querySelector('video')
    if (vid && vid !== wiredVideo) {
      wiredVideo = vid
      vid.addEventListener('seeking', onVideoSeeking)
      vid.addEventListener('seeked', () => { maybeScheduleUpgrade() })
      vid.addEventListener('playing', onVideoPlaying)
      vid.addEventListener('waiting', onVideoWaiting)
      vid.addEventListener('resize', () => { sendState() })
      vid.addEventListener('loadedmetadata', () => {
        if (desired) applyDesired(false, { nudge: desired.mode === 'auto' && desired.min !== 'auto' })
        sendState()
      })
    }
  }

  window.addEventListener('message', (e) => {
    const d = e.data
    if (!d || (d.__ytFeed !== 'quality' && d.__ytFeed !== 'audio') || e.source !== window.parent) return
    if (!isAllowedOrigin(e.origin)) return
    appOrigin = e.origin

    if (d.__ytFeed === 'audio') {
      if (d.op === 'ping') {
        const mp = getPlayer()
        if (mp) wireObservers(mp)
        sendAudioState(e.origin)
        return
      }
      if (d.op === 'set') {
        audioDesired = typeof d.trackId === 'string' && d.trackId
          ? { trackId: d.trackId }
          : { lang: typeof d.lang === 'string' ? d.lang : '' }
        audioAppliedKey = ''
        applyAudioDesired(true)
        sendAudioState(e.origin)
      }
      return
    }

    if (d.op === 'ping') {
      const mp = getPlayer()
      if (mp) wireObservers(mp)
      sendState(e.origin)
      return
    }

    if (d.op === 'set') {
      const mode = d.mode === 'fixed' ? 'fixed' : 'auto'
      const level = typeof d.level === 'string' && KNOWN_TIERS.has(d.level) ? d.level : null
      const min = typeof d.min === 'string' && (d.min === 'auto' || KNOWN_TIERS.has(d.min)) ? d.min : 'auto'
      desired = { mode, level, min }
      tempMode = null
      clearAdaptiveTimers()
      appliedKey = ''
      applyDesired(true, { nudge: mode === 'auto' && min !== 'auto' })
      sendState(e.origin)
    }
  })
})()
