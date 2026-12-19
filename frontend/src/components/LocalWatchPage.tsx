import { useEffect, useRef, useState } from 'react'
import { useTabShown } from '../lib/tabShown'
import { desktopApp } from '../lib/desktopApp'
import { apiFetch } from '../lib/api'
import { formatTime } from '../lib/time'
import { formatSize, watchedRatio } from '../lib/local'
import { useVolume, setAudioVolume } from '../hooks/audioStore'
import LocalControls from './LocalControls'
import { nextSpeed } from '../lib/playbackSpeeds'
import { actionFor } from '../lib/shortcuts'
import { FILE_RANGE, announce, holdKeys, nextSkip, rememberSpeed, stepSpeed, toggleBadge, toggleSpeed } from '../lib/speedKeys'
import SpeedBadge from './SpeedBadge'
import type { LocalFolder, LocalVideo } from '../lib/local'
import { t } from '../lib/i18n'
import { TITLE_RANK, useDocumentTitle } from '../lib/title'

type Props = {
  video: LocalVideo
  folder: LocalFolder | null
  // The rest of the folder, for the up-next list beside the player.
  siblings: LocalVideo[]
  onClose: () => void
  onSelect: (video: LocalVideo) => void
  // Called after a position is written, so the folder grid's resume bars update.
  onProgress?: () => void
}

// How often a playing video reports where it got to.
const REPORT_SEC = 5
// Below this, a position is a click, not a watch (the backend agrees).
const RESUME_MIN_SEC = 5
// Stopped this close to the end? Start from the top instead of the credits.
const RESUME_TAIL_SEC = 15

/** The player for a file in a local folder.
 *
 * A slimmer sibling of WatchPage: a local file has no description, transcript,
 * stats or channel, so what's left is the player, the file's own details, and
 * the rest of the folder to pick from. The player itself is the SAME one a
 * downloaded video uses — LocalControls — so the scrub preview, the shared
 * volume and the shortcuts all behave identically.
 */
export default function LocalWatchPage({ video, folder, siblings, onClose, onSelect, onProgress }: Props) {
  useDocumentTitle(video.title, TITLE_RANK.video)
  const videoRef = useRef<HTMLVideoElement>(null)
  // A tab opened behind the one you're in holds its video until you come to it.
  const tabShown = useTabShown()
  const heldBack = useRef(!tabShown)
  useEffect(() => {
    if (!tabShown || !heldBack.current) return
    heldBack.current = false
    void videoRef.current?.play().catch(() => {})
  }, [tabShown])
  const boxRef = useRef<HTMLDivElement>(null)
  const [hovering, setHovering] = useState(false)
  // Whether the control bar is up; the speed badge, set to Briefly, shows with it.
  const [barShown, setBarShown] = useState(true)
  const volume = useVolume()
  const volumeRef = useRef(volume)
  volumeRef.current = volume
  const resumedRef = useRef(false)

  // Where we left off. Resolved from the row we were handed — the folder listing
  // already carries it, so there's nothing extra to fetch.
  const resumeAt = (() => {
    const pos = video.position_seconds || 0
    const dur = video.duration_seconds || 0
    if (video.watched || pos <= RESUME_MIN_SEC) return 0
    if (dur > 0 && dur - pos <= RESUME_TAIL_SEC) return 0
    return pos
  })()

  // Everything that has to wait for the file's metadata: the resume seek (which
  // needs a seekable element) and the shared volume (the element starts at 1.0).
  const onLoadedMetadata = () => {
    const el = videoRef.current
    if (!el) return
    el.volume = Math.max(0, Math.min(1, volumeRef.current / 100))
    if (!resumedRef.current && resumeAt > 0) el.currentTime = resumeAt
    resumedRef.current = true
    boxRef.current?.focus()
    el.play().catch(() => {
      // Autoplay with sound can be refused; muted always plays, and the bar
      // makes it obvious how to get the sound back.
      el.muted = true
      el.play().catch(() => { /* leave it paused — the controls still work */ })
    })
  }

  // Follow the shared volume while playing (the slider writes to the store).
  useEffect(() => {
    const el = videoRef.current
    if (el && !el.muted) el.volume = Math.max(0, Math.min(1, volume / 100))
  }, [volume])

  const [instantFull, setInstantFull] = useState(false)
  const instantFullRef = useRef(false)
  const setInstantFullscreen = (next: boolean) => {
    const app = desktopApp()
    if (!app?.setVideoFullscreen) return false
    instantFullRef.current = next
    setInstantFull(next)
    void app.setVideoFullscreen(next).catch(() => {})
    return true
  }
  useEffect(() => {
    const app = desktopApp()
    const off = app?.onVideoFullscreenExit?.(() => {
      instantFullRef.current = false
      setInstantFull(false)
    })
    return () => {
      off?.()
      if (instantFullRef.current) {
        instantFullRef.current = false
        void app?.setVideoFullscreen?.(false).catch(() => {})
      }
    }
  }, [])

  const toggleFullscreen = () => {
    if (desktopApp()?.setVideoFullscreen) {
      setInstantFullscreen(!instantFullRef.current)
      return
    }
    if (document.fullscreenElement) document.exitFullscreen()
    else boxRef.current?.requestFullscreen?.()
  }

  // Report progress on a timer while it plays, and once more on the way out
  // (closing, switching video, navigating away) — the same contract the YouTube
  // side has with watch history.
  useEffect(() => {
    const report = (keepalive = false) => {
      const el = videoRef.current
      if (!el || !el.currentTime) return
      apiFetch(`/api/local/videos/${video.id}/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive,
        quiet: true,
        body: JSON.stringify({
          position_seconds: el.currentTime,
          duration_seconds: Math.round(Number.isFinite(el.duration) ? el.duration : 0),
        }),
      }).then(() => onProgress?.()).catch(() => { /* best-effort */ })
    }
    const id = window.setInterval(() => {
      const el = videoRef.current
      if (el && !el.paused) report()
    }, REPORT_SEC * 1000)
    const onHide = () => { if (document.visibilityState === 'hidden') report(true) }
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onHide)
      report(true)
    }
    // onProgress is a stable callback from App; re-running this per video is the
    // point (each mount reports for the video it was mounted with).
  }, [video.id])  // eslint-disable-line react-hooks/exhaustive-deps

  // Page-level shortcuts, matching the watch page's.
  useEffect(() => {
    const hold = holdKeys(() => {
      const el = videoRef.current
      if (!el) return null
      return {
        rate: () => el.playbackRate,
        setRate: (r: number) => { el.playbackRate = r },
        seekBy: (s: number) => { el.currentTime = Math.max(0, el.currentTime + s) },
        range: FILE_RANGE,
      }
    })
    const onKeyUp = (e: KeyboardEvent) => {
      const action = actionFor(e.key)
      if (action === 'holdBack' || action === 'holdForward' || action === 'back5' || action === 'forward5') {
        hold.up(action === 'holdForward' || action === 'forward5' ? 1 : -1)
      }
    }
    const onBlur = () => hold.cancel()
    const onKey = (e: KeyboardEvent) => {
      const el = videoRef.current
      if (!el) return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      // A shortcut is a BARE key, as everywhere else: chords belong to the
      // browser and the OS, and matching on `e.key` alone reads ⌘F as `f`.
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const seek = (delta: number) => { el.currentTime = Math.max(0, el.currentTime + delta) }
      // Which action, not which key: the bindings are a setting shared with the
      // watch page (lib/shortcuts.ts). `space` and `Escape` aren't in the table
      // — one plays, the other closes, whatever else is bound where.
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault()
        if (el.paused) void el.play().catch(() => {}); else el.pause()
        return
      }
      if (e.key === 'Escape') {
        if (instantFullRef.current) {
          e.preventDefault()
          setInstantFullscreen(false)
          return
        }
        if (!document.fullscreenElement) onClose()
        return
      }
      switch (actionFor(e.key)) {
        case 'playPause':
          e.preventDefault()
          if (el.paused) void el.play().catch(() => {}); else el.pause()
          break
        case 'mute': el.muted = !el.muted; break
        case 'fullscreen': toggleFullscreen(); break
        case 'back10': seek(-10); break
        case 'forward10': seek(10); break
        case 'volumeUp': e.preventDefault(); setAudioVolume(Math.min(100, volumeRef.current + 5)); break
        case 'volumeDown': e.preventDefault(); setAudioVolume(Math.max(0, volumeRef.current - 5)); break
        // Playback speed, one step along the speeds you chose. The bar's label
        // follows the element's ratechange, so it says the new speed.
        case 'speedUp': el.playbackRate = nextSpeed(el.playbackRate, 1); break
        case 'speedDown': el.playbackRate = nextSpeed(el.playbackRate, -1); break
        // The speed keys (lib/speedKeys.ts), as on the watch page.
        case 'speedToggle':
        case 'speedStepDown':
        case 'speedStepUp': {
          e.preventDefault()
          if (e.repeat) break
          const action = actionFor(e.key)
          const next = action === 'speedToggle'
            ? toggleSpeed(el.playbackRate, FILE_RANGE)
            : stepSpeed(el.playbackRate, action === 'speedStepUp' ? 1 : -1, FILE_RANGE)
          el.playbackRate = next
          rememberSpeed(next)
          announce(next)
          break
        }
        case 'back5':
        case 'holdBack':
          e.preventDefault(); if (!e.repeat) hold.down(-1); break
        case 'forward5':
        case 'holdForward':
          e.preventDefault(); if (!e.repeat) hold.down(1); break
        case 'skipLength': e.preventDefault(); if (!e.repeat) nextSkip(); break
        case 'speedBadge': e.preventDefault(); if (!e.repeat) toggleBadge(); break
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      hold.cancel()
    }
  }, [onClose])

  const upNext = siblings.filter((s) => s.id !== video.id)

  return (
    <div className="flex h-full flex-col">
      <div
        ref={boxRef}
        tabIndex={-1}
        data-theme="dark"
        className={instantFull
          ? `fixed inset-0 z-[70] h-dvh w-screen bg-black outline-none ${!barShown ? 'cursor-none' : ''}`
          : 'relative w-full shrink-0 bg-black outline-none aspect-video [&:fullscreen]:aspect-auto'
        }
        // So the speed badge can size itself by the video's width, as the
        // watch page's captions and badge do.
        style={{ containerType: 'inline-size' }}
        onMouseEnter={() => setHovering(true)}
        onMouseLeave={() => setHovering(false)}
      >
        <video
          key={video.id}
          ref={videoRef}
          src={video.file_url}
          onLoadedMetadata={onLoadedMetadata}
          onClick={() => {
            const el = videoRef.current
            if (!el) return
            if (el.paused) void el.play().catch(() => {}); else el.pause()
          }}
          // Behind another tab, it waits to be seen (lib/tabShown).
          autoPlay={tabShown}
          playsInline
          className="absolute inset-0 h-full w-full bg-black"
        />
        <SpeedBadge rate={() => videoRef.current?.playbackRate ?? 1} chrome={barShown} />
        <LocalControls
          videoRef={videoRef}
          src={video.file_url}
          hovering={hovering}
          onFullscreen={toggleFullscreen}
          onShown={setBarShown}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-6 px-4 py-4 md:px-6 lg:flex-row">
          <div className="min-w-0 flex-1 lg:max-w-[1100px]">
            <h1 className="text-xl font-semibold text-white">{video.title}</h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-shade-aa">
              {folder && <span className="text-white">{folder.name}</span>}
              {video.sub_dir && <span>· {video.sub_dir}</span>}
              <span>· {formatSize(video.filesize)}</span>
              {video.duration_seconds > 0 && <span>· {formatTime(video.duration_seconds)}</span>}
              {video.modified_at && <span>· {video.modified_at.slice(0, 10)}</span>}
            </div>
            <p className="mt-3 break-all rounded-lg bg-shade-12 px-3 py-2 font-mono text-xs text-shade-99">
              {folder ? `${folder.path}/${video.rel_path}` : video.rel_path}
            </p>
          </div>

          {upNext.length > 0 && (
            <div className="w-full lg:w-[400px] lg:flex-shrink-0">
              <h2 className="mb-2 text-sm font-medium text-white">{t('More in this folder')}</h2>
              <div className="flex flex-col gap-2">
                {upNext.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => onSelect(s)}
                    className="flex gap-2 rounded-lg p-1 text-left transition-colors hover:bg-shade-1c"
                  >
                    <div data-theme="dark" className="relative aspect-video w-[168px] flex-shrink-0 overflow-hidden rounded bg-shade-1c">
                      <img src={s.thumbnail_url} alt="" loading="lazy" className="h-full w-full object-cover" />
                      {s.duration_seconds > 0 && (
                        <span className="absolute bottom-1 right-1 rounded bg-black/80 px-1 text-[11px] text-white">
                          {formatTime(s.duration_seconds)}
                        </span>
                      )}
                      {watchedRatio(s) > 0 && (
                        <div className="absolute inset-x-0 bottom-0 h-0.5 bg-white/25">
                          <div className="h-full bg-red-600" style={{ width: `${watchedRatio(s) * 100}%` }} />
                        </div>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="line-clamp-2 text-sm text-white">{s.title}</div>
                      <div className="mt-0.5 text-xs text-shade-99">{formatSize(s.filesize)}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
