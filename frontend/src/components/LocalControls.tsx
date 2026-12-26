/**
 * The local player: a plain <video> dressed as the YouTube player.
 *
 * Two things live here, shared by everything that plays a file from disk — a
 * finished download on the watch page, and a file from a local folder:
 *
 *  - localPlayer(), which adapts an <video> to the slice of the IFrame API the
 *    watch page drives, so captions/history/shortcuts don't care about the source
 *  - LocalControls, our own control bar
 */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { useVolume, setAudioVolume, useBalance, useDefaultBalance, setBalance, setDefaultBalance, BALANCES, VOLUME_STEP } from '../hooks/audioStore'
import type { Balance } from '../hooks/audioStore'
import { useFocusMode, setFocusMode } from '../hooks/focusMode'
import { useFileBalance, useFileLoudness, useEmbedBalance, balanceSupported } from '../hooks/balancedVolume'
import { formatTime } from '../lib/time'
import { storyboardFrame, scaleToWidth } from '../lib/storyboard'
import type { StoryboardInfo } from '../lib/storyboard'
import { qualityLabel, qualityBadge, heightLabel, MIN_QUALITY_OPTIONS } from '../lib/quality'
import { useRemoteQuality } from '../hooks/videoQuality'
import { useRemoteAudioTrack, type AudioTrackInfo } from '../hooks/videoAudioTrack'
import { baseAudioLang } from '../lib/audioLang'
import { MarkTrack, loopBounds } from './PlayerMarks'
import { chapterAt, chapterMask } from '../lib/chapters'
import type { Chapter } from '../lib/chapters'
import type { Bookmark, Loop } from './PlayerMarks'
import { t } from '../lib/i18n'
import { playbackSpeeds } from '../lib/playbackSpeeds'
import { trueClock } from '../lib/trueClock'
import { shortcutLabel } from '../lib/shortcuts'
import { announce, EMBED_RANGE, FILE_RANGE, nextSkip, rememberSpeed } from '../lib/speedKeys'
import type { Range } from '../lib/speedKeys'
import { BadgeWhen, MenuColumn, SkipColumn, SkipLabel, SpeedStepper } from './SpeedMenu'

/**
 * One control-bar button, sized the way YouTube sizes its own.
 *
 * Measured off the desktop player at 1280x720 rather than guessed: every button
 * in `.ytp-chrome-bottom` is a **48x40 box with NO gap between them** and a
 * ~20px glyph centred inside. The rhythm comes from padding *within* each
 * button, not space between — which is why the row reads as roomy while staying
 * compact, and why the hit target is far bigger than it looks. A row of small
 * buttons with gaps between them gets both halves of that wrong.
 *
 * The hover affordance is theirs too, read off the stylesheet rather than eyed:
 * `.ytp-right-controls .ytp-button::before` is a 48px-wide pill at
 * `border-radius: 40px` filled with `rgba(255,255,255,.1)` — a stadium, which is
 * `rounded-full` on a box this shape. Not a small rounded rect, and not a circle
 * (YouTube only goes circular below its xsmall width breakpoint).
 *
 * Exported, and USED, by everything in this row — including the buttons the
 * watch page supplies (the caption menu, the pin, open-on-YouTube). Matching
 * these numbers by hand in each place is how they drift apart.
 */
export const BAR_BUTTON =
  'flex h-10 w-12 shrink-0 items-center justify-center rounded-full text-white transition-colors hover:bg-white/10'

// The scrub popup's size. Both sources render into it: the local <video>, and a
// storyboard frame scaled to match (see `sbFrame` below).
//
// 240 rather than something larger because the storyboard has to stay sharp:
// the sheets are served at a fixed tile size — 320x180 on the ones YouTube
// hands us for a typical video — and scaling past that only magnifies JPEG.
// A file on disk has no such ceiling, but one number keeps the two previews the
// same popup, which is the point.
const PREVIEW_W = 240
const PREVIEW_H = Math.round((PREVIEW_W * 9) / 16)

// How close to the video's edge the popup may get. 12px is the bar's own px-3
// gutter, so at either extreme the popup's edge lines up with the END OF THE
// TRACK rather than the edge of the video — without it the popup sits flush in
// the corner, which reads as clipped even though it isn't.
const PREVIEW_EDGE = 12
// It's centred on the cursor, so half of it is how far it can travel before
// that edge is reached.
const PREVIEW_STOP = PREVIEW_W / 2 + PREVIEW_EDGE

/** Where the popup's centre sits: the hovered point, stopped short of both ends.
 *
 *  CSS rather than a number because the stops are px while the position is a %,
 *  and only the browser knows the player's width. Exported to be testable —
 *  jsdom discards a `clamp()` outright, so reading it back off the element
 *  proves nothing. */
export function previewLeft(ratio: number): string {
  return `clamp(${PREVIEW_STOP}px, ${(ratio * 100).toFixed(2)}%, calc(100% - ${PREVIEW_STOP}px))`
}

// The slice of the YouTube IFrame API the rest of this component drives the
// player through. A downloaded file is played by a plain <video>, so it gets an
// adapter with the same shape (below) and every caller — history, captions,
// keyboard shortcuts, the shared volume — works unchanged either way.
export type PlayerApi = {
  setVolume: (v: number) => void
  getVolume: () => number
  isMuted: () => boolean
  mute: () => void
  unMute: () => void
  playVideo: () => void
  pauseVideo: () => void
  getPlayerState: () => number
  getCurrentTime: () => number
  getDuration: () => number
  seekTo: (seconds: number, allowSeekAhead: boolean) => void
  // YouTube's own name for the quality it settled on ("hd1080", "large", …).
  // Optional: the embed player has it natively, a <video> has a real height
  // instead (see localPlayer, which leaves this off deliberately).
  getPlaybackQuality?: () => string
  // YouTube's metadata for what's loaded. Undocumented but stable, and the one
  // field read here is `isLive` — the only straight answer anyone gives about a
  // broadcast (see playerIsLive).
  getVideoData?: () => { isLive?: boolean } | undefined
  // Playback speed. Both sources have it — the embed natively, a <video> through
  // its `playbackRate` (see localPlayer) — but optional all the same, because a
  // player can be handed to us before the IFrame API has finished wiring it up
  // and the bar reads the rate on every poll.
  getPlaybackRate?: () => number
  setPlaybackRate?: (rate: number) => void
}

/** Wrap a <video> element (optionally paired with a separate <audio> track for
 *  direct-stream playback) in the PlayerApi, matching YouTube's conventions:
 *  volume is 0–100 (not 0–1), and the state codes are 0 = ended, 1 = playing,
 *  2 = paused — the only three values any caller here compares against. */
export function localPlayer(el: HTMLVideoElement, audioEl?: HTMLAudioElement | null): PlayerApi {
  const sound = audioEl ?? el
  return {
    setVolume: (v) => { sound.volume = Math.max(0, Math.min(1, v / 100)) },
    getVolume: () => sound.volume * 100,
    isMuted: () => sound.muted,
    mute: () => { sound.muted = true },
    unMute: () => { sound.muted = false },
    playVideo: () => {
      if (audioEl) {
        if (Math.abs(audioEl.currentTime - el.currentTime) > 0.15) audioEl.currentTime = el.currentTime
        audioEl.playbackRate = el.playbackRate
        void audioEl.play().catch(() => { /* autoplay policy */ })
      }
      void el.play().catch(() => { /* autoplay policy */ })
    },
    pauseVideo: () => {
      el.pause()
      audioEl?.pause()
    },
    getPlayerState: () => (el.ended ? 0 : el.paused ? 2 : 1),
    getCurrentTime: () => el.currentTime,
    getDuration: () => (Number.isFinite(el.duration) ? el.duration : 0),
    seekTo: (seconds) => {
      el.currentTime = seconds
      if (audioEl) audioEl.currentTime = seconds
    },
    // A source with no end reports `Infinity` for its duration — which is what
    // an endless one is. (getDuration above hides that from callers who want a
    // number; this is the one place it means something.)
    getVideoData: () => ({ isLive: el.duration === Infinity }),
    getPlaybackRate: () => el.playbackRate,
    setPlaybackRate: (rate) => {
      el.playbackRate = rate
      if (audioEl) audioEl.playbackRate = rate
    },
  }
}

/** Is this a live broadcast?
 *
 *  Asked of the player rather than of the video row, because liveness is a
 *  property of the MOMENT: a stream that was live an hour ago is a recording
 *  now, and a stored flag would be wrong by exactly as long as it has been
 *  since the last sync. The player is watching the thing.
 *
 *  Except that the embed doesn't always notice: watched from behind the edge,
 *  it can keep saying `isLive` after the broadcast is over. But a broadcast
 *  still on air can't END under you — its edge keeps moving ahead of the play
 *  head — so a player that has ended (state 0) is holding a recording,
 *  whatever the flag says.
 */
export function playerIsLive(p: PlayerApi | null | undefined): boolean {
  return Boolean(p?.getVideoData?.()?.isLive) && p?.getPlayerState() !== 0
}

/** How far behind the broadcast still counts as watching it live.
 *
 *  Never zero: the play head runs a few seconds behind the edge even when you
 *  have done nothing but press play — that gap IS the buffer — and a threshold
 *  tighter than it would leave the "jump to live" button lit the whole time. */
export const LIVE_EDGE_SEC = 10

/** How much of the volume each block of its bar stands for. */
const VOLUME_BLOCK = 10

const balanceName = (b: Balance) =>
  b === 'off' ? t('Off') : b === 'video' ? t('Balanced') : t('Even voices')
const balanceHint = (b: Balance) =>
  b === 'off' ? t('The sound as it was uploaded')
    : b === 'video' ? t('Videos match each other. Best for music')
      : t('Also brings up quiet speakers in a video')

/** Bars for the level; for Even voices, someone talking. */
function BalanceIcon({ balance, className }: { balance: Balance; className: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden>
      {balance === 'voices'
        ? <path d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c0-3.3 2.9-5.5 6.5-5.5s6.5 2.2 6.5 5.5M16.5 5.5a4 4 0 0 1 0 4M19.5 3a8 8 0 0 1 0 9" />
        : <path d="M4 10v4M8 6v12M12 9v6M16 5v14M20 10v4" />}
    </svg>
  )
}

/** Our control bar, in place of the player's own.
 *
 *  For a file on disk it replaces the browser's native bar, which can't show a
 *  scrub preview: hovering the progress bar seeks a second, hidden <video> of the
 *  same file to that moment and shows the frame, exactly like the card's preview
 *  scrubber — the file is already there, so the frame is instant and needs no
 *  storyboard fetch.
 *
 *  It also drives the YouTube embed, where `player` stands in for `videoRef`.
 *  The difference is only in how state arrives: a <video> tells us when it
 *  changes, the embed has to be asked. There is no scrub preview there — the
 *  frames aren't ours to seek.
 *
 *  That second mode only runs with the companion extension installed, which is
 *  what strips YouTube's own overlays from inside the iframe. Without it the
 *  watch page keeps YouTube's controls and never renders this bar over an embed
 *  (see EMBED_OWN_CONTROLS in WatchPage), so the bar can look the same in both
 *  modes — there is no leftover chrome for it to paint over. */
export type StreamTrackOption = {
  id: string
  height: number
  label: string
}

export default function LocalControls({ videoRef, audioRef, player, src, embedKey, channelId, storyboard, hovering, onFullscreen, embedHost, nextControl, leftControls, rightControls, extraControls, bookmarks, loop, others, chapters, streamTracks, activeStreamTrackId, onSelectStreamTrack, streamAudioTracks, activeStreamAudioTrackId, onSelectStreamAudioTrack, onShown }: {
  // One of these two. `videoRef` + `src` give the scrub preview its frames
  // directly; over the embed, `storyboard` supplies them instead.
  videoRef?: RefObject<HTMLVideoElement | null>
  /** Companion <audio> element when playing a direct split video+audio stream. */
  audioRef?: RefObject<HTMLAudioElement | null>
  player?: RefObject<PlayerApi | null>
  src?: string
  /** Video identifier for embed bridges (balance + quality) so per-video state resets cleanly. */
  embedKey?: string
  /** Channel ID for per-channel audio track memory. */
  channelId?: string | null
  // YouTube's scrub sprite sheets, for the embed. Null until they arrive (or if
  // the video has none) — the preview falls back to the timestamp alone.
  storyboard?: StoryboardInfo | null
  hovering: boolean
  onFullscreen: () => void
  // Where the embed's iframe lives, for balanced volume: the levelling happens
  // inside that frame (see balancedVolume's useEmbedBalance). Unused with `videoRef`,
  // whose element we can route ourselves.
  embedHost?: RefObject<HTMLElement | null>
  // The page's "next video" button, sitting where YouTube puts it: immediately
  // after play/pause, before the volume group. The page owns it because only it
  // knows what comes next.
  nextControl?: ReactNode
  // Controls the page owns, placed in the row instead of floating over the
  // video: `leftControls` after the clock; `rightControls` opening the
  // right-hand group, where YouTube keeps CC; `extraControls` after the
  // resolution.
  leftControls?: ReactNode
  rightControls?: ReactNode
  extraControls?: ReactNode
  // Drawn on the track: bookmarks as ticks, the A–B loop as a span (MarkTrack).
  // They need no click handling here — the bar already seeks to wherever you
  // click it, which for a tick is the moment it marks.
  bookmarks?: Bookmark[]
  loop?: Loop
  /** The video's other saved passages, drawn faint (see MarkTrack). */
  others?: Loop[]
  // The video's chapters: the track is cut at each one, and the scrub preview
  // names the one under the cursor.
  chapters?: Chapter[]
  /** Direct-stream resolution choices (used when falling back from embed-disabled videos). */
  streamTracks?: StreamTrackOption[]
  activeStreamTrackId?: string | null
  onSelectStreamTrack?: (trackId: string) => void
  /** Direct-stream audio language tracks (when falling back from embed-disabled multi-audio videos). */
  streamAudioTracks?: AudioTrackInfo[]
  activeStreamAudioTrackId?: string | null
  onSelectStreamAudioTrack?: (track: AudioTrackInfo) => void
  // Told each time the bar shows or hides, for what shows with it (the speed
  // badge, set to Briefly).
  onShown?: (shown: boolean) => void
}) {
  const [time, setTime] = useState(0)
  // The track's length. On a recording that's the video's; on a broadcast it's
  // where the edge was when you last reached the end of the track — held there
  // rather than following the edge, so the bar stands still while you watch
  // behind it (see sync).
  const [duration, setDuration] = useState(0)
  const durationRef = useRef(0)
  // Where the broadcast has got to: what the player reports as its duration.
  // The same as `duration` on a recording.
  const [edge, setEdge] = useState(0)
  const [paused, setPaused] = useState(true)
  const [muted, setMuted] = useState(false)
  // A live broadcast is a different bar: no end to run towards, so no clock
  // counting down to one (see the LIVE pill below).
  const [live, setLive] = useState(false)
  const [resolution, setResolution] = useState<string | null>(null)
  // Playback speed, read off the player rather than held here: the keyboard
  // shortcuts change it on the player directly (see WatchPage), and a second
  // copy in this component would be the one that goes stale.
  const [rate, setRate] = useState(1)
  // A speed set behind the embed's back — by another extension, on the video
  // inside it — which the embed doesn't know of and goes on calling 1×. Read
  // off the embed's own time, which it gives away (lib/trueClock): every frame,
  // as the poll's quarter seconds are too coarse for it. Shown in place of
  // what the embed says, and held through a pause or a seek.
  const measuredRate = useRef<number | null>(null)
  const [rateMenu, setRateMenu] = useState(false)
  const rateRef = useRef<HTMLDivElement>(null)
  // Whether the pointer is over the speed control — the menu it opened by
  // hovering shouldn't be shut by the click that follows.
  const rateHoverRef = useRef(false)
  const [qualityMenu, setQualityMenu] = useState(false)
  const qualityRef = useRef<HTMLDivElement>(null)
  const qualityHoverRef = useRef(false)
  const [balanceMenu, setBalanceMenu] = useState(false)
  const [audioMenu, setAudioMenu] = useState(false)
  const audioMenuRef = useRef<HTMLDivElement>(null)
  const audioHoverRef = useRef(false)
  const [hoverRatio, setHoverRatio] = useState<number | null>(null)
  // The slider reads and writes the SHARED volume (the same store the previews
  // and the embed use), so a level set here follows you to the next video.
  const volume = useVolume()
  const balanceKey = embedKey ?? src ?? ''
  const balance = useBalance(balanceKey)
  const defaultBalance = useDefaultBalance()
  const noElement = useRef<HTMLMediaElement | null>(null)
  const noHost = useRef<HTMLElement | null>(null)
  const soundRef: RefObject<HTMLMediaElement | null> = audioRef ?? videoRef ?? noElement
  const fileBalance = videoRef ? balance : 'off'
  useFileBalance(soundRef, embedKey ?? src, fileBalance, useFileLoudness(src, fileBalance === 'video'))
  const embedBalance = useEmbedBalance(embedHost ?? noHost, embedKey ?? src, videoRef ? 'off' : balance, volume)
  const remoteQuality = useRemoteQuality(embedHost ?? noHost, embedKey ?? src, !videoRef)
  const remoteAudio = useRemoteAudioTrack(embedHost ?? noHost, embedKey ?? src, channelId, !videoRef)
  const canBalance = videoRef ? balanceSupported() : embedBalance.available
  const volGroupRef = useRef<HTMLDivElement>(null)
  const volumePressRef = useRef(false)
  const barRef = useRef<HTMLDivElement>(null)
  const scrubRef = useRef<HTMLVideoElement>(null)
  const draggingRef = useRef(false)

  // Whichever source we were handed, through one shape. Rebuilt per call — the
  // adapter is three lines of closures over the element, not a resource.
  const api = (): PlayerApi | null => {
    const el = videoRef?.current
    return el ? localPlayer(el, audioRef?.current) : player?.current ?? null
  }

  useEffect(() => {
    // A file's own playbackRate is the truth, whoever set it.
    if (videoRef || !player || typeof requestAnimationFrame !== 'function') return
    const clock = trueClock()
    let raf = 0
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame)
      const p = player.current
      if (!p) return
      clock.read(now, p.getCurrentTime(), p.getPlaybackRate?.() || 1, p.getPlayerState() === 1)
      measuredRate.current = clock.held()
    }
    raf = requestAnimationFrame(frame)
    return () => { cancelAnimationFrame(raf); measuredRate.current = null }
  }, [videoRef, player])

  // Mirror the source's state. A <video> tells us when it changes, which covers
  // every way the position can move (the keyboard shortcuts, the resume seek);
  // the embed says nothing, so it gets asked four times a second — the same rate
  // `timeupdate` fires at anyway.
  useEffect(() => {
    const sync = () => {
      const p = api()
      if (!p) return
      const now = p.getCurrentTime()
      setTime(now)
      // Buffering counts as running, so a stall neither flips the button to
      // "play" nor pins the bar open. (localPlayer never reports it.)
      const s = p.getPlayerState()
      setPaused(s !== 1 && s !== 3)
      setMuted(p.isMuted())
      // Polled with everything else rather than read once: over the embed the
      // answer isn't there at all until the player has loaded the video, and a
      // stream can end while you're watching it, which turns it into an
      // ordinary recording under the same bar.
      const isLive = playerIsLive(p)
      setLive(isLive)
      const end = p.getDuration()
      setEdge(end)
      // A broadcast's edge grows by the second. Followed live, it would slide
      // every point on the track — the fill, the marks, where a click lands —
      // under you as you watched half an hour behind it. So the track keeps the
      // length it had and catches up only when you play into its end, and then
      // once, to wherever the edge has got to. At the edge itself that's every
      // few seconds, which is the track keeping pace with the broadcast.
      if (!isLive || !durationRef.current || now >= durationRef.current) durationRef.current = end
      setDuration(durationRef.current)
      // Polled like the rest: a keyboard shortcut, or a player rebuilt under us
      // (which starts over at 1×), both change this without telling the bar.
      const r = p.getPlaybackRate?.() ?? 1
      // Faster than the broadcast is only possible behind it. Caught up, the
      // player would just stall waiting for the next second to air — so back to
      // 1×, as YouTube's own player does.
      if (isLive && end > 0 && end - now <= LIVE_EDGE_SEC && r > 1) {
        p.setPlaybackRate?.(1)
        setRate(1)
      } else {
        setRate(measuredRate.current ?? r)
      }
      // What's actually on screen. A file knows its own height; the embed only
      // has YouTube's name for the quality it settled on, which drifts on its
      // own while it's on auto — so this is polled with everything else rather
      // than read once.
      const vid = videoRef?.current
      setResolution(vid ? heightLabel(vid.videoHeight) : qualityLabel(p.getPlaybackQuality?.()))
    }
    sync()
    const el = videoRef?.current
    const ael = audioRef?.current
    const events = ['timeupdate', 'play', 'pause', 'seeked', 'durationchange', 'volumechange', 'loadedmetadata', 'ratechange']
    if (el) events.forEach((e) => el.addEventListener(e, sync))
    if (ael) ael.addEventListener('volumechange', sync)
    const id = el ? undefined : window.setInterval(sync, 250)
    return () => {
      if (el) events.forEach((e) => el.removeEventListener(e, sync))
      if (ael) ael.removeEventListener('volumechange', sync)
      if (id) window.clearInterval(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef, audioRef, player])

  // The speed menu closes on the next click anywhere else — including on the
  // video, which is how you dismiss it without choosing.
  useEffect(() => {
    if (!rateMenu) return
    const onDown = (e: MouseEvent) => {
      if (rateRef.current && !rateRef.current.contains(e.target as Node)) setRateMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [rateMenu])

  useEffect(() => {
    if (!qualityMenu) return
    const onDown = (e: MouseEvent) => {
      if (qualityRef.current && !qualityRef.current.contains(e.target as Node)) setQualityMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [qualityMenu])

  useEffect(() => {
    if (!balanceMenu) return
    const onDown = (e: MouseEvent) => {
      if (volGroupRef.current && !volGroupRef.current.contains(e.target as Node)) setBalanceMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [balanceMenu])

  useEffect(() => {
    if (!audioMenu) return
    const onDown = (e: MouseEvent) => {
      if (audioMenuRef.current && !audioMenuRef.current.contains(e.target as Node)) setAudioMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [audioMenu])

  const hoverTime = hoverRatio !== null && duration ? hoverRatio * duration : null
  useEffect(() => {
    if (scrubRef.current && hoverTime !== null) scrubRef.current.currentTime = hoverTime
  }, [hoverTime])
  // The popup fades out rather than vanishing, so it still renders for a beat
  // after the cursor leaves. Hold the last hovered spot for that beat: reading
  // the live (now null) values would snap it to the middle showing 0:00 on the
  // way out. The scrub video keeps following hoverTime, so it doesn't re-seek.
  const lastHover = useRef({ ratio: 0.5, time: 0 })
  if (hoverRatio !== null && hoverTime !== null) lastHover.current = { ratio: hoverRatio, time: hoverTime }
  const shownRatio = hoverRatio ?? lastHover.current.ratio
  const shownTime = hoverTime ?? lastHover.current.time

  const ratioAt = (clientX: number) => {
    const bar = barRef.current
    if (!bar) return null
    const r = bar.getBoundingClientRect()
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width))
  }
  const seekTo = (clientX: number) => {
    const p = api()
    const ratio = ratioAt(clientX)
    if (!p || ratio === null || !duration) return
    p.seekTo(ratio * duration, true)
    setTime(ratio * duration)
  }

  // Shown while the pointer is over the player, and whenever it's paused — a
  // paused video with no controls looks broken.
  //
  // Focus mode gives up that second rule deliberately: it exists for watching
  // by keyboard, where pausing is one of the things that kept painting the bar
  // back over the picture. There, moving the cursor onto the video is the whole
  // way in — and it's how you get back to this button to turn it off.
  const focus = useFocusMode()
  // An open menu keeps the bar up in either mode: it's a menu you opened, and
  // fading it out from under the cursor would be the bar cancelling a choice.
  const show = (focus ? hovering : hovering || paused) || rateMenu || qualityMenu || audioMenu || balanceMenu
  useEffect(() => { onShown?.(show) }, [show])  // eslint-disable-line react-hooks/exhaustive-deps
  // On a broadcast the track's length is an edge the play head is allowed to
  // pass (see sync), and reads a hair past even at the real one (the two are
  // measured a moment apart), so the ratio needs a ceiling it never needed on
  // a file.
  const progress = duration ? Math.min(1, time / duration) : 0
  // Inside a running A-B repeat the red fill starts at A, not at the start of
  // the video: what's been played is this pass through the passage, so the bar
  // reads as progress through it. Outside the passage (or with none running)
  // it's the whole video's, as ever.
  const loopEnds = loop && duration ? loopBounds(loop, duration) : null
  const fillFrom = loopEnds && time >= loopEnds.a && time <= loopEnds.b ? loopEnds.a / duration : 0
  // How far back in the stream you are. At the edge this is the buffer and
  // nothing more; further back it's where you scrubbed to. Measured from the
  // real edge, not the track's held length.
  const behind = Math.max(0, edge - time)
  // `edge > 0` because a player that hasn't loaded yet reports 0 for both,
  // and a zero gap would otherwise read as "at the edge" over a 0:00 clock.
  const atLive = live && edge > 0 && behind <= LIVE_EDGE_SEC

  // The frame under the cursor, cut from YouTube's sprite sheet. Follows
  // `shownTime` rather than `hoverTime` so it holds its picture while the popup
  // fades out, the same way the timestamp does.
  const sbFrame = storyboard && !src
    ? storyboardFrame(storyboard, shownTime, scaleToWidth(storyboard, PREVIEW_W))
    : null
  const hasFrame = Boolean(src) || Boolean(sbFrame)
  const hoverChapter = chapterAt(chapters, shownTime)
  // Cuts the track and its fill — not the play head, the hover line or the
  // marks, which sit outside the masked layer.
  const mask = chapterMask(chapters, duration)

  // The box itself never takes the pointer: its top is a transparent fade 2rem
  // tall, laid over whatever the player has there — the panel over the video's
  // last lines, most of all, which it made unclickable. Only the controls take
  // it, and only while they're showing; a press on the fade lands on the video
  // beneath, the way it does on any player. The controls' padding counts as
  // controls: a press on the strip under the buttons used to fall through to
  // the video and play or pause it.
  const shownVolume = muted ? 0 : volume

  const applyVolume = (v: number) => {
    if (v > 0) api()?.unMute()
    setAudioVolume(v)
  }

  // Non-passive wheel listener on the volume cluster so scrolling over the
  // mute icon, slider, or percentage steps volume smoothly without scrolling the page.
  const wheelStateRef = useRef({ shownVolume, applyVolume })
  wheelStateRef.current = { shownVolume, applyVolume }
  useEffect(() => {
    const el = volGroupRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return
      e.preventDefault()
      const { shownVolume: cur, applyVolume: apply } = wheelStateRef.current
      apply(cur + (e.deltaY < 0 ? VOLUME_STEP : -VOLUME_STEP))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const takesPointer = show ? 'pointer-events-auto' : ''
  return (
    // A container, so what the page puts in the row can drop out when the
    // player is too narrow for it (the chapter button does).
    <div
      className={`@container/controls pointer-events-none absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/80 to-transparent pt-8 transition-opacity duration-150 ${
        show ? 'opacity-100' : 'opacity-0'
      }`}
    >
      {/* Scrub preview — a fixed-width popup so it keeps its size when clamped
          against either edge. Sits clear of the bar: the container's bottom
          padding, the button row and the bar's own hit area come to ~4.5rem, so
          anything shorter puts the timestamp on top of the track. With no frame
          to show it narrows to just the timestamp, and sits lower to match. */}
      <div
        className="pointer-events-none absolute transition-opacity duration-75"
        style={{
          bottom: hasFrame ? '4.75rem' : '3.25rem',
          width: PREVIEW_W,
          left: previewLeft(shownRatio),
          transform: 'translateX(-50%)',
          opacity: hoverRatio !== null ? 1 : 0,
        }}
      >
        {src ? (
          <video
            ref={scrubRef}
            src={src}
            muted
            preload="auto"
            className="rounded border border-white/20 bg-black object-cover shadow-lg"
            style={{ width: PREVIEW_W, height: PREVIEW_H, maxWidth: 'none' }}
          />
        ) : sbFrame && (
          /* The same popup over the embed, its frame cut out of one of YouTube's
             sprite sheets. Scaled to the popup's width so it lines up with the
             <video> above — sheets differ in frame size between videos, so a
             fixed scale would not. */
          <div
            data-testid="scrub-storyboard"
            className="rounded border border-white/20 bg-black shadow-lg"
            style={{
              width: sbFrame.fw,
              height: sbFrame.fh,
              backgroundImage: `url(${sbFrame.url})`,
              backgroundPosition: `${sbFrame.bgX}px ${sbFrame.bgY}px`,
              backgroundRepeat: 'no-repeat',
              backgroundSize: `${sbFrame.sheetW}px ${sbFrame.sheetH}px`,
            }}
          />
        )}
        <div className="mt-1 text-center">
          {hoverChapter?.title && (
            <div data-testid="scrub-chapter" className="mb-0.5 truncate text-sm font-medium text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.8)]">
              {hoverChapter.title}
            </div>
          )}
          <span className="inline-block rounded bg-black/80 px-1.5 py-0.5 text-sm font-semibold text-white">
            {formatTime(shownTime)}
          </span>
        </div>
      </div>

      <div className={`px-3 pb-2 ${takesPointer}`}>
        {/* Progress bar. The padded wrapper is the hit area (and the measured rect —
            its horizontal edges match the track's). */}
        <div
          ref={barRef}
          className="group/bar cursor-pointer py-2 pb-2"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            draggingRef.current = true
            seekTo(e.clientX)
          }}
          onPointerMove={(e) => {
            setHoverRatio(ratioAt(e.clientX))
            if (draggingRef.current) seekTo(e.clientX)
          }}
          // Drop the preview as soon as the cursor leaves the BAR — leaving it to
          // the whole controls area kept the thumbnail up while you were off using
          // the buttons. A drag holds the pointer capture, which suppresses this,
          // so scrubbing past the ends is unaffected.
          onPointerLeave={() => setHoverRatio(null)}
          onPointerUp={() => { draggingRef.current = false }}
        >
          {/* Thickens on hover, YouTube-style, to make the target read as grabbable. */}
          <div className="relative h-1.5 transition-all group-hover/bar:h-2">
            <div
              data-testid="track-rail"
              className="absolute inset-0 overflow-hidden rounded-full bg-white/30"
              style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
            >
              <div
                data-testid="track-fill"
                className="absolute inset-y-0 bg-red-500"
                style={{ left: `${fillFrom * 100}%`, width: `${Math.max(0, progress - fillFrom) * 100}%` }}
              />
            </div>
            {/* Bookmarks and the A–B loop, on the track they're positions on.
                Clicking a mark seeks to the exact moment it marks rather than to
                wherever on the track the click landed. */}
            <MarkTrack
              bookmarks={bookmarks ?? []}
              loop={loop ?? { a: null, b: null }}
              others={others ?? []}
              duration={duration}
              onSeek={(seconds) => {
                const p = api()
                if (!p) return
                p.seekTo(seconds, true)
                setTime(seconds)
              }}
            />
            {hoverRatio !== null && (
              <div
                className="pointer-events-none absolute top-1/2 h-3 w-0.5 -translate-y-1/2 bg-white/50"
                style={{ left: `${hoverRatio * 100}%` }}
              />
            )}
            <div
              className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-red-500 shadow"
              style={{ left: `${progress * 100}%` }}
            />
          </div>
        </div>

        {/* Play / mute / clock on the left, fullscreen on the right. Everything
            here also has a keyboard shortcut (k, m, f) — see the key handler. */}
        <div className="flex items-center text-white">
          <button
            onClick={() => { const p = api(); if (!p) return; if (paused) p.playVideo(); else p.pauseVideo() }}
            className={BAR_BUTTON}
            title={paused ? t('Play ({key})', { key: shortcutLabel('playPause') }) : t('Pause ({key})', { key: shortcutLabel('playPause') })}
          >
            <svg className="h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              {paused ? <path d="M8 5v14l11-7z" /> : <path d="M6 5h4v14H6zm8 0h4v14h-4z" />}
            </svg>
          </button>
          {nextControl}
          {/* Mute, and the volume over it: hovering opens one panel, the slider
              at its foot, closest to the cursor, and how the volume is balanced
              above. On touch the slider sits in the row and a button opens the
              rest. The mouse wheel adjusts the volume anywhere over the cluster. */}
          <div ref={volGroupRef} className="group/vol relative flex items-center" data-testid="volume-group">
            <button
              onClick={() => { const p = api(); if (!p) return; if (p.isMuted()) p.unMute(); else p.mute() }}
              className={BAR_BUTTON}
              title={muted ? t('Unmute ({key})', { key: shortcutLabel('mute') }) : t('Mute ({key})', { key: shortcutLabel('mute') })}
            >
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                {muted || volume === 0
                  ? <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3 2.7-2.7a1 1 0 0 0-1.4-1.4L15.1 10.6l-2.7-2.7v8.2l2.7-2.7 2.7 2.7a1 1 0 0 0 1.4-1.4L16.5 12z" />
                  : <path d="M3 9v6h4l5 5V4L7 9H3zm11.5 3a4 4 0 0 0-2.2-3.6v7.2A4 4 0 0 0 14.5 12z" />}
              </svg>
            </button>
            <div
              className="flex items-center hoverable:invisible hoverable:absolute hoverable:bottom-full hoverable:left-0 hoverable:z-10 hoverable:pb-1 hoverable:opacity-0 transition-opacity duration-150 hoverable:group-hover/vol:visible hoverable:group-hover/vol:opacity-100 hoverable:group-has-[:focus-visible]/vol:visible hoverable:group-has-[:focus-visible]/vol:opacity-100 hoverable:group-has-[:active]/vol:visible hoverable:group-has-[:active]/vol:opacity-100"
            >
              <div className={`flex items-center gap-2 hoverable:flex-col-reverse hoverable:items-stretch hoverable:gap-0 hoverable:overflow-hidden hoverable:rounded-lg hoverable:bg-shade-28 hoverable:shadow-2xl hoverable:ring-1 hoverable:ring-white/10 ${canBalance ? 'hoverable:w-72' : 'hoverable:w-44'}`}>
                <div className="hoverable:px-3 hoverable:py-2">
                  <div className="relative ml-2 flex h-6 w-24 shrink-0 items-center rounded has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-white/40 hoverable:ml-0 hoverable:w-full">
                    {/* A block for each 10%; a key or the wheel, which move by 5,
                        can leave one half full. */}
                    <div aria-hidden data-testid="volume-blocks" className="pointer-events-none flex h-1.5 w-full gap-px hoverable:gap-0.5">
                      {Array.from({ length: 100 / VOLUME_BLOCK }, (_, i) => (
                        <div key={i} className="flex-1 overflow-hidden rounded-[2px] bg-white/25 first:rounded-l-[3px] last:rounded-r-[3px]">
                          <div
                            className="h-full bg-white"
                            style={{ width: `${Math.max(0, Math.min(1, shownVolume / VOLUME_BLOCK - i)) * 100}%` }}
                          />
                        </div>
                      ))}
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={VOLUME_STEP}
                      value={shownVolume}
                      onPointerDown={() => { volumePressRef.current = true }}
                      onPointerUp={() => { volumePressRef.current = false }}
                      onPointerCancel={() => { volumePressRef.current = false }}
                      // Pressed anywhere, a block fills whole.
                      onChange={(e) => {
                        const v = Number(e.target.value)
                        applyVolume(volumePressRef.current ? Math.ceil(v / VOLUME_BLOCK) * VOLUME_BLOCK : v)
                      }}
                      title={t('Volume ({up}/{down})', { up: shortcutLabel('volumeUp'), down: shortcutLabel('volumeDown') })}
                      aria-label={t('Volume')}
                      className="volume-slider absolute inset-y-0 cursor-pointer touch-none"
                    />
                  </div>
                </div>
                {canBalance && (
                  <>
                    <button
                      type="button"
                      onClick={() => setBalanceMenu((v) => !v)}
                      aria-expanded={balanceMenu}
                      aria-label={t('Volume balance')}
                      title={t('Volume balance: {mode}', { mode: balanceName(balance) })}
                      data-testid="balance-button"
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors hoverable:hidden ${
                        balance !== 'off' ? 'bg-tint-3ea6ff/20 text-tint-3ea6ff ring-1 ring-tint-3ea6ff/40' : 'text-white/70'
                      }`}
                    >
                      <BalanceIcon balance={balance} className="h-4 w-4" />
                    </button>
                    <div
                      role="radiogroup"
                      aria-label={t('Volume balance')}
                      data-testid="balance-options"
                      className={`${balanceMenu ? '' : 'hidden'} absolute bottom-full left-0 z-10 w-72 rounded-lg bg-shade-28 py-1.5 text-sm text-white shadow-2xl ring-1 ring-white/10 hoverable:static hoverable:block hoverable:w-full hoverable:rounded-none hoverable:border-b hoverable:border-white/10 hoverable:shadow-none hoverable:ring-0`}
                    >
                      {/* Not on touch, where a small player hasn't the height for it. */}
                      <div className="hidden justify-between px-3 pb-1 text-[11px] font-medium text-white/50 hoverable:flex">
                        <span className="uppercase tracking-wider">{t('Volume balance')}</span>
                        {balance !== defaultBalance && <span>{t('This video only')}</span>}
                      </div>
                      {/* Choosing is for this video; the chosen one can then be
                          made the default, which is marked as such. */}
                      {BALANCES.map((b) => (
                        <div key={b} className="relative">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={balance === b}
                            onClick={() => setBalance(balanceKey, b)}
                            className="flex w-full items-start gap-2 px-3 py-1.5 text-left transition-colors hover:bg-white/10"
                            data-testid={`balance-option-${b}`}
                          >
                            <span className="w-3.5 shrink-0 text-center text-xs leading-5 text-white">
                              {balance === b ? '✓' : ''}
                            </span>
                            <span className="flex-1">
                              <span className="flex justify-between leading-5">
                                {balanceName(b)}
                                {defaultBalance === b && <span className="text-xs leading-5 text-white/50">{t('Default')}</span>}
                              </span>
                              <span className="block text-xs leading-4 text-white/60">{balanceHint(b)}</span>
                            </span>
                          </button>
                          {balance === b && defaultBalance !== b && (
                            <button
                              type="button"
                              onClick={() => setDefaultBalance(b)}
                              className="absolute right-2 top-1.5 rounded px-1 text-xs leading-5 text-tint-3ea6ff transition-colors hover:bg-white/15"
                              data-testid="balance-set-default"
                            >
                              {t('Set as default')}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
            <span
              data-testid="volume-readout"
              className="ml-1.5 mr-1 inline-flex min-w-[2.25rem] hoverable:-ml-1.5 items-center gap-1 text-left text-xs font-medium tabular-nums text-white/90"
            >
              {shownVolume}%
              {/* Which way it's balanced, with the panel closed: Even voices is
                  the one worth remembering to turn off before music. */}
              {canBalance && balance !== 'off' && (
                <span title={balanceName(balance)} data-testid={`balance-sign-${balance}`}>
                  <BalanceIcon balance={balance} className="h-3.5 w-3.5 text-tint-3ea6ff" />
                </span>
              )}
            </span>
          </div>
          {/* Playback speed. A menu rather than a click-through cycle: eight rates
              are too many to step past one at a time, and the label has to say
              where you are anyway. Left group, with the other things that belong
              to this video rather than to the player's chrome.
              On a broadcast too: behind the edge, faster is how you catch up.
              At the edge it can't go faster than the broadcast airs, so the
              poll drops it back to 1× there (see sync).

              Opens on hover where there's a pointer, like the volume beside it,
              and on a tap where there isn't — the click still toggles it for
              touch and the keyboard, except that a click on a menu the hover
              already opened leaves it open. Centred on the button and flush
              against it, for the same straight way up. */}
          <div
            ref={rateRef}
            className="relative flex"
            // Speed and skip length are one hover: either button opens the
            // one panel, and moving between them keeps it open.
            onPointerEnter={(e) => { if (e.pointerType !== 'touch') { rateHoverRef.current = true; setRateMenu(true) } }}
            onPointerLeave={(e) => { if (e.pointerType !== 'touch') { rateHoverRef.current = false; setRateMenu(false) } }}
          >
            {(() => {
              const speedRange: Range = videoRef ? FILE_RANGE : EMBED_RANGE
              const applyRate = (r: number) => {
                api()?.setPlaybackRate?.(r)
                setRate(r)  // the poll would catch up, a quarter-second late
                rememberSpeed(r)
                announce(r)
              }
              const cycleSpeed = () => {
                const list = playbackSpeeds().filter((s) => s >= speedRange.min && s <= speedRange.max)
                if (!list.length) return rate
                return list.find((s) => s > rate + 0.001) ?? list[0]
              }
              return (
                <>
                  <button
                    onClick={() => {
                      if (rateHoverRef.current) {
                        applyRate(cycleSpeed())
                        setRateMenu(true)
                      } else {
                        setRateMenu((v) => !v)
                      }
                    }}
                    className={`${BAR_BUTTON} text-sm tabular-nums`}
                    aria-haspopup="menu"
                    aria-expanded={rateMenu}
                    aria-label={t('Playback speed')}
                    title={t('Playback speed ({slower} and {faster})', { slower: shortcutLabel('speedDown'), faster: shortcutLabel('speedUp') })}
                    data-testid="speed-button"
                  >
                    {rate}×
                  </button>
                  {/* How far Z and X skip, which E steps through (lib/speedKeys). A
                      broadcast's edge has nothing to skip into. */}
                  {!live && (
                    <button
                      onClick={() => {
                        if (rateHoverRef.current) {
                          nextSkip()
                          setRateMenu(true)
                        } else {
                          setRateMenu((v) => !v)
                        }
                      }}
                      className={`${BAR_BUTTON} text-sm tabular-nums`}
                      aria-haspopup="menu"
                      aria-expanded={rateMenu}
                      aria-label={t('How far Z and X skip')}
                      title={t('How far {back} and {forward} skip ({next})', {
                        back: shortcutLabel('holdBack'), forward: shortcutLabel('holdForward'), next: shortcutLabel('skipLength'),
                      })}
                      data-testid="skip-button"
                    >
                      <SkipLabel />
                    </button>
                  )}
                  {rateMenu && (
                    // Same sheet as the caption menu — check in a fixed gutter so
                    // the numbers line up whichever row is ticked. Speeds and skip
                    // lengths side by side, badge toggle below, and quick +/- stepper
                    // at the bottom closest to the pointer entering from the bar.
                    <div
                      role="menu"
                      className="absolute bottom-full left-0 z-10 overflow-hidden rounded-lg bg-shade-28 py-1.5 text-sm text-white shadow-2xl ring-1 ring-white/10"
                    >
                      <div className="flex">
                        {/* Fastest at the top, so up means more here as it does on
                            the volume slider beside it. */}
                        <MenuColumn
                          heading={t('Speed')}
                          items={[...playbackSpeeds()].reverse()}
                          current={rate}
                          label={(r) => `${r}×`}
                          onPick={applyRate}
                        />
                        {!live && <SkipColumn />}
                      </div>
                      <BadgeWhen />
                      <SpeedStepper rate={rate} range={speedRange} onChange={applyRate} />
                    </div>
                  )}
                </>
              )
            })()}
          </div>
          {/* Where you are. On a recording that's a position out of a total; on a
              broadcast there is no total — only the edge, which moves — so the
              clock gives way to the thing you actually want to know and to do:
              am I live, and take me there. */}
          {live ? (
            <div className="flex items-center px-2">
              {/* How far into the broadcast you are, counted from when it went
                  on air. Not the distance back from the edge: that number runs
                  backwards while the picture runs forwards, and at the edge it's
                  a jittering "-0:04" that says nothing but "the buffer exists".
                  This one just tells you where you are, the way the clock on a
                  recording does — only without a total to divide it by. */}
              <span
                data-testid="live-elapsed"
                className="mr-2 text-sm tabular-nums text-white/90"
                title={t('How far into the broadcast you are')}
              >
                {formatTime(time)}
              </span>
              <button
                onClick={() => {
                  const p = api()
                  if (!p || !edge) return
                  // The edge is wherever the stream has got to, which is what
                  // duration reports on a broadcast. Seeking there and playing is
                  // one gesture: you can be behind because you paused. The track
                  // comes along — you're at its end now.
                  p.seekTo(edge, true)
                  setTime(edge)
                  durationRef.current = edge
                  setDuration(edge)
                  p.playVideo()
                }}
                disabled={atLive}
                data-testid="live-pill"
                aria-label={atLive ? t('Watching live') : t('Jump to live')}
                title={atLive ? t('Watching live') : t('Jump to live')}
                className={`flex items-center gap-1.5 rounded px-1 py-0.5 text-sm font-medium ${
                  atLive ? 'cursor-default text-white' : 'text-white/70 hover:text-white'
                }`}
              >
                {/* Red while you're at the edge, grey once you've fallen behind —
                    the same tell YouTube uses, and the reason the word alone
                    isn't enough: "LIVE" is true of the stream either way. */}
                <span className={`h-2 w-2 rounded-full ${atLive ? 'bg-red-600' : 'bg-white/50'}`} />
                {t('LIVE')}
              </button>
            </div>
          ) : (
            /* 14px and 8px of padding, both YouTube's. */
            <span className="whitespace-nowrap px-2 text-sm tabular-nums text-white/90">
              {formatTime(time)} / {formatTime(duration)}
            </span>
          )}
          {leftControls}
          {/* No gap, like YouTube's: each button carries its own padding (see
              BAR_BUTTON), which spaces the row evenly and keeps the hit targets
              full-size. */}
          <div className="ml-auto flex items-center">
            {/* Audio language track selector — sits beside the caption button on multi-audio videos. */}
            {(() => {
              const directAudio = Boolean(videoRef && streamAudioTracks && streamAudioTracks.length > 1 && onSelectStreamAudioTrack)
              const embedAudio = Boolean(!videoRef && remoteAudio.available && remoteAudio.tracks.length > 1)
              if (!directAudio && !embedAudio) return null
              const tracks = directAudio ? (streamAudioTracks ?? []) : remoteAudio.tracks
              const currentId = directAudio ? activeStreamAudioTrackId : remoteAudio.currentId
              const onPick = directAudio ? onSelectStreamAudioTrack! : remoteAudio.selectTrack
              const activeTrack = tracks.find((tr) => tr.id === currentId) ?? tracks[0]
              const shortCode = activeTrack ? baseAudioLang(activeTrack.lang).toUpperCase() : ''
              return (
                <div
                  ref={audioMenuRef}
                  className="relative flex"
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') { audioHoverRef.current = true; setAudioMenu(true) } }}
                  onPointerLeave={(e) => { if (e.pointerType !== 'touch') { audioHoverRef.current = false; setAudioMenu(false) } }}
                >
                  <button
                    onClick={() => {
                      if (audioHoverRef.current) setAudioMenu(true)
                      else setAudioMenu((v) => !v)
                    }}
                    className="flex h-10 shrink-0 items-center gap-1 rounded-full px-2.5 text-sm tabular-nums text-white/90 transition-colors hover:bg-white/10 hover:text-white"
                    aria-haspopup="menu"
                    aria-expanded={audioMenu}
                    aria-label={t('Audio track')}
                    title={activeTrack ? `${t('Audio track')}: ${activeTrack.name}` : t('Audio track')}
                    data-testid="audio-track-button"
                  >
                    <svg className="h-4 w-4 shrink-0 text-white/80" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                      <path d="M12 3a9 9 0 0 0-9 9v7c0 1.1.9 2 2 2h3v-8H5v-1a7 7 0 0 1 14 0v1h-3v8h3c1.1 0 2-.9 2-2v-7a9 9 0 0 0-9-9z" />
                    </svg>
                    <span>{shortCode || t('Audio')}</span>
                  </button>
                  {audioMenu && (
                    <div
                      role="menu"
                      aria-label={t('Audio track')}
                      data-testid="audio-track-menu"
                      className="absolute bottom-full right-0 z-10 max-h-72 min-w-[220px] overflow-y-auto rounded-lg bg-shade-28 py-1.5 text-sm text-white shadow-2xl ring-1 ring-white/10"
                    >
                      <div className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-white/50">
                        {t('Audio track')}
                      </div>
                      {tracks.map((tr) => {
                        const checked = activeTrack?.id === tr.id
                        return (
                          <button
                            key={tr.id}
                            role="menuitemradio"
                            aria-checked={checked}
                            onClick={() => { onPick(tr); setAudioMenu(false) }}
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-white/10"
                            data-testid={`audio-track-option-${tr.lang || tr.id}`}
                          >
                            <span className="w-3.5 shrink-0 text-center text-xs text-white">
                              {checked ? '✓' : ''}
                            </span>
                            <span className="flex-1 truncate">{tr.name}</span>
                            {tr.isOriginal && (
                              <span className="shrink-0 rounded bg-white/10 px-1 py-0.5 text-[10px] font-medium leading-none text-white/75">
                                {t('Original')}
                              </span>
                            )}
                            {tr.isAutoDubbed && !tr.isOriginal && (
                              <span className="shrink-0 rounded bg-white/10 px-1 py-0.5 text-[10px] font-medium leading-none text-white/60">
                                {t('Auto-dub')}
                              </span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })()}
            {rightControls}
            {/* Direct-stream resolution picker (when playing an embed-disabled video via backend stream) */}
            {videoRef && streamTracks && streamTracks.length > 0 && onSelectStreamTrack ? (
              (() => {
                const activeTrack = streamTracks.find((tr) => tr.id === activeStreamTrackId) ?? streamTracks[0]
                const buttonText = resolution ?? activeTrack?.label ?? t('Auto')
                return (
                  <div
                    ref={qualityRef}
                    className="relative flex"
                    onPointerEnter={(e) => { if (e.pointerType !== 'touch') { qualityHoverRef.current = true; setQualityMenu(true) } }}
                    onPointerLeave={(e) => { if (e.pointerType !== 'touch') { qualityHoverRef.current = false; setQualityMenu(false) } }}
                  >
                    <button
                      onClick={() => {
                        if (qualityHoverRef.current) setQualityMenu(true)
                        else setQualityMenu((v) => !v)
                      }}
                      className="flex h-10 shrink-0 items-center gap-1 rounded-full px-2.5 text-sm tabular-nums text-white/90 transition-colors hover:bg-white/10 hover:text-white"
                      aria-haspopup="menu"
                      aria-expanded={qualityMenu}
                      aria-label={t('Video quality')}
                      title={t('Video quality')}
                      data-testid="quality-button"
                    >
                      <span>{buttonText}</span>
                    </button>
                    {qualityMenu && (
                      <div
                        role="menu"
                        aria-label={t('Video quality')}
                        data-testid="quality-menu"
                        className="absolute bottom-full right-0 z-10 min-w-[160px] overflow-hidden rounded-lg bg-shade-28 py-1.5 text-sm text-white shadow-2xl ring-1 ring-white/10"
                      >
                        <div className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-white/50">
                          {t('Quality')}
                        </div>
                        {streamTracks.map((tr) => {
                          const checked = activeTrack?.id === tr.id
                          const badge = tr.height >= 2160 ? '4K' : tr.height >= 1440 ? '2K' : tr.height >= 720 ? 'HD' : null
                          return (
                            <button
                              key={tr.id}
                              role="menuitemradio"
                              aria-checked={checked}
                              onClick={() => { onSelectStreamTrack(tr.id); setQualityMenu(false) }}
                              className="flex w-full items-center gap-2 px-3 py-1.5 text-left tabular-nums transition-colors hover:bg-white/10"
                              data-testid={`quality-option-${tr.id}`}
                            >
                              <span className="w-3.5 shrink-0 text-center text-xs text-white">
                                {checked ? '✓' : ''}
                              </span>
                              <span className="flex-1">{tr.label}</span>
                              {badge && (
                                <span className="rounded bg-white/10 px-1 py-0.5 text-[10px] font-semibold leading-none text-white/75">
                                  {badge}
                                </span>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })()
            ) : !videoRef && remoteQuality.available ? (
              (() => {
                const liveRes = qualityLabel(remoteQuality.current) ?? heightLabel(remoteQuality.videoHeight) ?? resolution
                const buttonText = liveRes ?? t('Auto')
                const minLabel = remoteQuality.minQuality === 'auto' ? null : qualityLabel(remoteQuality.minQuality)
                const hasMinFloor = remoteQuality.mode === 'auto' && remoteQuality.minQuality !== 'auto'
                const levels = remoteQuality.levels.filter((q) => qualityLabel(q) !== null)
                return (
                  <div
                    ref={qualityRef}
                    className="relative flex"
                    onPointerEnter={(e) => { if (e.pointerType !== 'touch') { qualityHoverRef.current = true; setQualityMenu(true) } }}
                    onPointerLeave={(e) => { if (e.pointerType !== 'touch') { qualityHoverRef.current = false; setQualityMenu(false) } }}
                  >
                    <button
                      onClick={() => {
                        if (qualityHoverRef.current) setQualityMenu(true)
                        else setQualityMenu((v) => !v)
                      }}
                      className="flex h-10 shrink-0 items-center gap-1 rounded-full px-2.5 text-sm tabular-nums text-white/90 transition-colors hover:bg-white/10 hover:text-white"
                      aria-haspopup="menu"
                      aria-expanded={qualityMenu}
                      aria-label={t('Video quality')}
                      title={hasMinFloor && minLabel
                        ? t('Video quality (Auto, min {min})', { min: minLabel })
                        : t('Video quality')}
                      data-testid="quality-button"
                    >
                      <span>{buttonText}</span>
                      {hasMinFloor && (
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-tint-3ea6ff"
                          aria-hidden
                        />
                      )}
                    </button>
                    {qualityMenu && (
                      <div
                        role="menu"
                        aria-label={t('Video quality')}
                        data-testid="quality-menu"
                        className="absolute bottom-full right-0 z-10 min-w-[196px] overflow-hidden rounded-lg bg-shade-28 py-1.5 text-sm text-white shadow-2xl ring-1 ring-white/10"
                      >
                        <div className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-white/50">
                          {t('Quality')}
                        </div>
                        <button
                          role="menuitemradio"
                          aria-checked={remoteQuality.mode === 'auto'}
                          onClick={() => remoteQuality.selectQuality('auto')}
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-white/10"
                          data-testid="quality-option-auto"
                        >
                          <span className="w-3.5 shrink-0 text-center text-xs text-white">
                            {remoteQuality.mode === 'auto' ? '✓' : ''}
                          </span>
                          <span className="flex-1">
                            {remoteQuality.mode === 'auto' && liveRes
                              ? t('Auto ({res})', { res: liveRes })
                              : t('Auto')}
                          </span>
                        </button>
                        {levels.map((q) => {
                          const label = qualityLabel(q)
                          if (!label) return null
                          const badge = qualityBadge(q)
                          const checked = remoteQuality.mode === 'fixed' && remoteQuality.lockedLevel === q
                          return (
                            <button
                              key={q}
                              role="menuitemradio"
                              aria-checked={checked}
                              onClick={() => remoteQuality.selectQuality(q)}
                              className="flex w-full items-center gap-2 px-3 py-1.5 text-left tabular-nums transition-colors hover:bg-white/10"
                              data-testid={`quality-option-${q}`}
                            >
                              <span className="w-3.5 shrink-0 text-center text-xs text-white">
                                {checked ? '✓' : ''}
                              </span>
                              <span className="flex-1">{label}</span>
                              {badge && (
                                <span className="rounded bg-white/10 px-1 py-0.5 text-[10px] font-semibold leading-none text-white/75">
                                  {badge}
                                </span>
                              )}
                            </button>
                          )
                        })}
                        <div className="mt-1.5 border-t border-white/10 px-3 pt-2 pb-1">
                          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-white/50">
                            <span>{t('Auto min')}</span>
                          </div>
                          <div className="flex items-center gap-1">
                            {MIN_QUALITY_OPTIONS.map((opt) => {
                              const active = remoteQuality.minQuality === opt
                              const text = opt === 'auto' ? t('Off') : (qualityLabel(opt) ?? opt)
                              return (
                                <button
                                  key={opt}
                                  type="button"
                                  onClick={() => remoteQuality.selectMinQuality(opt)}
                                  aria-pressed={active}
                                  data-testid={`quality-min-${opt}`}
                                  className={`flex-1 rounded px-1.5 py-1 text-xs tabular-nums transition-colors ${
                                    active
                                      ? 'bg-white/20 font-medium text-white'
                                      : 'text-white/65 hover:bg-white/10 hover:text-white'
                                  }`}
                                >
                                  {text}
                                </button>
                              )
                            })}
                          </div>
                          {minLabel && (
                            <p className="mt-1.5 text-[11px] leading-snug text-white/50">
                              {t('Scales up to max, keeps ≥ {min}', { min: minLabel })}
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )
              })()
            ) : resolution && (
              <span
                className="select-none px-2 text-sm tabular-nums text-white/90"
                title={videoRef ? t('Resolution of the file') : t('YouTube\'s current quality')}
              >
                {resolution}
              </span>
            )}
            {extraControls}
            {/* Focus mode. Sits with fullscreen rather than with the volume
                groups because it's the same kind of thing they are: not about
                this video, but about how much of the player you want to see. */}
            <button
              onClick={() => setFocusMode(!focus)}
              className={`${BAR_BUTTON} ${focus ? '' : 'text-white/60'}`}
              aria-pressed={focus}
              aria-label={t('Focus mode')}
              data-testid="focus-button"
              title={focus
                ? t('Focus mode on — the bar follows the cursor only')
                : t('Focus mode — keep the bar down unless the cursor is on the video')}
            >
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                {/* A cursor, because that's the rule: in focus mode the bar
                    answers the pointer and nothing else. Deliberately NOT a
                    viewfinder or any other cornered glyph — fullscreen is four
                    corner brackets and sits immediately to the right of this, so
                    anything bracket-shaped here reads as a second fullscreen
                    button. A solid diagonal shares no silhouette with it. */}
                <path d="M5 2 17 14h-5.1l2.9 5.9-2.7 1.3L9.2 15.4 5 19z" />
              </svg>
            </button>
            <button
              onClick={onFullscreen}
              className={BAR_BUTTON}
              title={t('Fullscreen ({key})', { key: shortcutLabel('fullscreen') })}
            >
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
