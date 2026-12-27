import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import type { PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react'
import type { VideoItem } from '../App'
import { ensureYTApi, hideYouTubeCaptions } from './VideoCard'
import SaveToPlaylist from './SaveToPlaylist'
import { useVolume, setAudioVolume, VOLUME_STEP } from '../hooks/audioStore'
import { pushToast } from '../hooks/toastStore'
import { useFocusMode } from '../hooks/focusMode'
import { formatTime, timeAgo } from '../lib/time'
import LocalControls, { localPlayer, playerIsLive, BAR_BUTTON } from './LocalControls'
import VolumeBlocks from './VolumeBlocks'
import { getMinQualityPref } from '../lib/quality'
import { baseAudioLang, pickPreferredAudioTrack, resolvedAudioLang, saveChannelAudioLang } from '../lib/audioLang'
import type { AudioTrackInfo } from '../hooks/videoAudioTrack'
import { nextSpeed } from '../lib/playbackSpeeds'
import { actionFor, shortcutLabel } from '../lib/shortcuts'
import type { PlayerApi } from './LocalControls'
import { usePlayerMarks, BookmarkMenu, ChapterMenu, NoteBox, EmbedMarkRail, LoopMenu, MomentThumb, PIN_ICON, LOOP_START_ICON, PENCIL_ICON, loopActive, loopLabel } from './PlayerMarks'
import { useFileFrames } from '../lib/frameGrab'
import { hasCleanEmbed } from '../lib/ext'
import { desktopApp } from '../lib/desktopApp'
import { maySoundAutoplay } from '../lib/autoplay'
import { useTabShown, whenTabShown } from '../lib/tabShown'
import { formatCount, linkify } from '../lib/richText'
import Comments, { CommentList, useComments, type Sort as CommentSort } from './Comments'
import VideoPanel, { PANEL_UNIT, PanelScroll, PanelTab } from './VideoPanel'
import NotesPanel from './NotesPanel'
import ChatReplay, { useChatReplay } from './ChatReplay'
import ChatOverlay from './ChatOverlay'
import Danmaku, { DanmakuControl } from './Danmaku'
import DanmakuPhrases from './DanmakuPhrases'
import { loadDanmaku, saveDanmaku } from '../lib/danmaku'
import { loadChatOverlay, saveChatOverlay } from '../lib/chatOverlay'
import { DictionaryTip, useCaptionLookup, type CaptionLookup } from './CaptionLookup'
import { videoPanelDefault, type PanelTabKey, type VideoPanelTab } from '../lib/videoPanel'
import AskPanel from './AskPanel'
import type { StoryboardInfo } from '../lib/storyboard'
import { chapterAt, type Chapter } from '../lib/chapters'
import { MENU_LAYER, inPortal, usePopover } from '../lib/popover'
import { looksWrittenIn, t, tc, translateTarget } from '../lib/i18n'
import { TITLE_RANK, useDocumentTitle } from '../lib/title'
import { captionDefaults } from '../lib/captionDefaults'
import { loadChannelCaptions, saveChannelCaptions } from '../lib/channelCaptions'
import { splitTimed } from '../lib/captionSplit'
import { linesAt, sentenceLinesAt, toSentences, type CaptionLine, type Cue } from '../lib/captionLines'
import { pickMain as pickMainSlots, pickSecond as pickSecondSlots } from '../lib/captionSlots'
import { CAPTION_DISPLAY_DEFAULTS, CAPTION_PREFS_KEY, CAPTION_SIZE_MAX, CAPTION_SIZE_MIN, CAPTION_SIZE_STEP, loadCaptionPrefs, roundSize, type CaptionPos, type CaptionPrefs } from '../lib/captionPrefs'
import { savePref } from '../lib/prefs'
import { EMBED_RANGE, FILE_RANGE, holdKeys, nextSkip, rememberSpeed, stepSpeed, toggleBadge, toggleSpeed, announce } from '../lib/speedKeys'
import SpeedBadge from './SpeedBadge'
import { onYouTube, opensElsewhere } from '../lib/links'

// Turn YouTube's own controls off and drive the embed with OUR control bar — the
// same one a downloaded file gets.
//
// What it buys: one bar everywhere, our marks drawn on a track we own, and no
// guessing about YouTube's chrome — the fade timing can't drift out of sync with
// controls that no longer exist, and the sheet that watches for mouse movement
// can stay put instead of dodging YouTube's buttons.
//
// What it costs: YouTube's quality and subtitle menus go with them. (Speed is
// not among them any more — our bar has its own, see LocalControls.)
//
// Gated on the extension because `controls=0` alone isn't enough: it takes away
// the control BAR and leaves the title, avatar, centre play button and share row
// sitting on top of ours. Without the extension there is no way to remove those,
// so we leave YouTube's controls up and lay our marks over them instead — the
// other branch of every conditional below. Both paths ship.
//
// Read at module scope on purpose: it decides a playerVar, so it has to be
// settled before the first player is built and must not change under one.
const EMBED_OWN_CONTROLS = hasCleanEmbed()

type Props = {
  videoId: string
  // Metadata when we arrived from a card (renders instantly, no fetch flash).
  // Absent on a cold load / back-forward, where we fetch by id instead.
  video?: VideoItem | null
  // The filters in force on the page behind this overlay, as a query string,
  // so the up-next suggestion comes from the list you were actually browsing.
  // Empty when nothing is filtering it (the feed, a cold load).
  nextFilter?: string
  // Seconds to start at, when the URL's `?t=` said so — a handoff from
  // somewhere that already knew the position, which beats stored history.
  startAt?: number | null
  // Which side panel to open on. Set when we were sent here to look at
  // something in particular — a summary notification opens Ask on its answer.
  initialPanel?: 'transcript' | 'ask' | null
  onChannelClick: (channelId: string) => void
  onDownload: (video: VideoItem) => void
  isDownloaded: boolean
  // A finished download exists on disk, so we play that file instead of the
  // YouTube embed (see the player effect).
  hasLocalFile: boolean
  // Whether hasLocalFile is an answer yet: the downloads list is fetched once at
  // startup, so on a cold load of /watch/:id it can still be in flight here.
  downloadsKnown: boolean
  rating?: 'like' | 'dislike' | 'none'
  onRate?: (video: VideoItem, rating: 'like' | 'dislike' | 'none') => void
}

/** A transcript line with the searched-for text marked. */
function highlight(text: string, query: string): ReactNode {
  const q = query.trim()
  if (!q) return text
  const parts = text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'))
  return parts.map((p, i) =>
    i % 2 ? <mark key={i} className="rounded bg-tint-3ea6ff/30 px-0.5 text-white">{p}</mark> : p
  )
}

// A local transcription job. `covered`/`duration` are seconds of audio, which is
// the only honest progress bar available: the work is measured in audio, not in
// requests. 'stalled' is a job a server restart killed — it reads as an offer to
// resume rather than a spinner that will never stop.
type GenState = {
  status: 'none' | 'running' | 'done' | 'error' | 'stalled'
  covered: number
  duration: number
  lang: string
  error: string
  supported?: boolean
}

// Sentinel for the second-subtitle slot meaning "AI-translate the main track into
// Traditional Chinese" rather than "use the video's own track for this language".
const AI_ZH = 'ai-zh'

// AI translation streams as playback approaches, the way a video buffers ahead —
// the first lines land in seconds on a long video and we never pay to translate a
// stretch nobody watches. It arrives as whole SENTENCES, not per-cue text: a cue
// is a mid-clause fragment whose split point doesn't survive translation (English
// trails its modifiers where Chinese leads them), so demanding a per-cue mapping
// makes the model drop lines. See the backend's `_to_sentences`.
const AI_SENTENCES = 10        // sentences per request
const AI_LOOKAHEAD_SEC = 20    // keep this many seconds ahead of the play head translated
// Runaway guard for the transcript's translate-everything loop: 40 x 10 sentences
// covers a very long video, and a bug can't spend the API key past it.
const AI_TRANSCRIPT_MAX_BATCHES = 40

// Watch history. Ten seconds is often enough that closing the tab loses almost
// nothing, and rare enough to be invisible next to the caption traffic.
const HISTORY_REPORT_SEC = 10
// Resuming below this isn't worth the jump — you'd re-watch it anyway.
const RESUME_MIN_SEC = 10
// Nor is resuming this close to the end: the video restarts instead, so a
// finished video doesn't reopen onto its own credits.
const RESUME_TAIL_SEC = 20
// How far from the position we asked for still counts as "the seek landed" —
// see the confirmation in the resume effect. Wide on purpose: it separates a
// seek that worked from one that vanished, and the two are minutes apart.
const RESUME_CONFIRM_SEC = 30
// How long to wait for playback to actually start before giving up on
// confirming (× 250ms).
const RESUME_CONFIRM_TRIES = 40
// How often we ask the player whether it has ended. Half a second is under the
// threshold where the up-next card would feel like it arrived late, and the call
// is a property read on an object we already hold.
const END_POLL_MS = 500

// Which side of the player the panel over the video sits on. A layout choice,
// so unlike whether it's ON it does carry over: remembering it fetches nothing.
const PANEL_SIDE_KEY = 'ytfeed:video-panel-side' as const
type PanelSide = 'left' | 'right'
function loadPanelSide(): PanelSide {
  try { return localStorage.getItem(PANEL_SIDE_KEY) === 'left' ? 'left' : 'right' } catch { return 'right' }
}
// The panel's width, in the one place: the panel draws at it and the captions
// step aside by it. It scales with the player, as its type does (see
// PANEL_UNIT): 320px over a 1024px player. The floor keeps a phone-sized
// player's panel readable; below about 17 units its header's tabs wrap onto a
// line of their own (VideoPanel) rather than the floor widening to fit them.
const PANEL_WIDTH = `max(calc(12 * ${PANEL_UNIT}), 31.25%)`
// The same width measured off the player box from anywhere inside it (it's the
// size container), for the caption spacer below — a % there would be a share
// of the caption row, which the panel has already narrowed.
// How far into a chapter ‹ goes back to its start rather than to the one before.
const CHAPTER_RESTART_S = 3
// How long the pointer rests on the video's edge before the panel shows for a
// look: long enough that passing over the edge on the way out doesn't.
const PEEK_DWELL_MS = 200
// The half-oval to rest on: 40×160 on a 1280-wide player, no smaller than
// 28×112 in a small window.
const PEEK_TAB_W = 'max(28px, 3.125cqw)'
const PEEK_TAB_H = 'max(112px, 12.5cqw)'
const PEEK_TAB_ICON = 'max(16px, 1.6cqw)'
const PANEL_WIDTH_CQ = `max(calc(12 * ${PANEL_UNIT}), 31.25cqw)`
// How far a caption keeps from either edge while the panel is open, in place of
// the usual 5%: the panel has already taken a third of the frame, so the room
// beside it goes to the words.
const CAPTION_PANEL_GAP = '0.5rem'

// One language's caption block, cloning youtube.com's rolling captions: per-line
// rgba(8,8,8,.75) box hugging the text, white sans-serif scaled to the player,
// stacked oldest-on-top. Word-by-word lines pin LEFT in a fixed-width box so a
// building line grows without shoving earlier words; whole-line (manual) subs
// center and use the full width. Rendered once for the main track and, with dual
// subtitles on, again for the second — the two blocks stack.
// `lookup` (paused only) makes each line's words something to rest the pointer on;
// `track` keys its lines apart from the other track's.
function CaptionBlock({ lines, size, lookup, track }: { lines: CaptionLine[]; size: number; lookup: CaptionLookup; track: number }) {
  // A track is all one kind, so if none are word-by-word they're manual subs.
  const manual = lines.every((l) => !l.wordByWord)
  return (
    <div
      style={{
        // Manual (centered) captions are as wide as their longest line, up to
        // the row; word-by-word gets a fixed ≈40-char box so its left edge stays
        // put as words append. Never shrunk by the row: it's the spacer beside
        // it that gives way (see the caption overlay).
        width: manual ? 'auto' : 'min(90%, 20em)',
        maxWidth: '100%',
        flexShrink: 0,
        // Measured from youtube.com's own player: 2.5%-of-width font, weight 400,
        // normal line-height, its exact font stack.
        fontFamily: '"YouTube Noto", Roboto, Arial, Helvetica, Verdana, "PT Sans Caption", sans-serif',
        // `size` scales that: everything else here is in em or a share of the
        // width, so the whole block — box, padding, the word-by-word line's
        // fixed width — grows with the text rather than around it.
        fontSize: `${2.5 * size}cqw`,
        fontWeight: 400,
        lineHeight: 'normal',
        // YouTube renders captions with grayscale smoothing, which on macOS looks
        // lighter than the default subpixel — a big part of why ours read "bolder".
        WebkitFontSmoothing: 'antialiased',
        MozOsxFontSmoothing: 'grayscale',
      }}
    >
      {lines.map((line, i) => {
        const { style: lookupStyle, ...lookupProps } = lookup.lineProps(`${track}:${i}`, line.text)
        return (
          // display:flex blockifies the span so its background fills the whole line
          // box (leading included) — stacked lines then abut with no gap, like
          // YouTube. Word-by-word lines pin left; whole-line (manual) captions center.
          <div key={i} style={{ display: 'flex', justifyContent: line.wordByWord ? 'flex-start' : 'center' }}>
            <span
              {...lookupProps}
              style={{
                color: '#fff',
                background: 'rgba(8, 8, 8, 0.75)',
                padding: '0 0.25em',  // YouTube: 0 vertical, ~6px horizontal
                textAlign: line.wordByWord ? 'left' : 'center',
                ...lookupStyle,
              }}
            >
              {lookup.renderText(`${track}:${i}`, line.text)}
            </span>
          </div>
        )
      })}
    </div>
  )
}

// One caption block's row, beside the panel when it's over the video.
//
// The row stops at the panel's edge, and a spacer as wide as the panel sits at
// its far end: block and spacer centre together, which puts the block on the
// centre of the WHOLE picture — where captions belong, panel or not. A block
// too long for that gives the spacer up first (only the spacer shrinks), so the
// caption slides away from the panel rather than under it, and only wraps once
// it has the whole row.
function CaptionRow({ panelSide, children }: { panelSide: PanelSide | null; children: ReactNode }) {
  const spacer = panelSide && <div aria-hidden style={{ flex: `0 1 ${PANEL_WIDTH_CQ}`, minWidth: 0 }} />
  return (
    <div className="flex justify-center">
      {panelSide === 'right' && spacer}
      {children}
      {panelSide === 'left' && spacer}
    </div>
  )
}

type DetailsTab = 'info' | 'comments' | 'transcript' | 'ask'

// The round buttons that float at the bottom of a scrolling list: back to top,
// and sync to video.
const FLOAT_BUTTON = 'pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full bg-shade-27 text-white shadow-lg ring-1 ring-white/10 transition-colors hover:bg-shade-3f'

// Crosshair: "put me back on the play head" — a directional arrow would be
// wrong half the time (it can be either way).
const SyncIcon = () => (
  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
    <circle cx="12" cy="12" r="6" />
    <path strokeLinecap="round" d="M12 2v3m0 14v3M2 12h3m14 0h3" />
  </svg>
)

// One icon per tab, shared by the switch under the video and the panel over it
// (which alone has Chapters/Bookmarks/Repeat, and Notes).
const TAB_ICONS: Record<PanelTabKey | VideoPanelTab, ReactNode> = {
  info: (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path strokeLinecap="round" d="M12 11v5M12 7.5v.01" />
    </svg>
  ),
  comments: (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinejoin="round" d="M4 5h16v11H9l-5 4V5z" />
    </svg>
  ),
  transcript: (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h10" />
    </svg>
  ),
  // The bookmark button's own shape, outlined.
  bookmarks: (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinejoin="round" d="M17 3H7a2 2 0 0 0-2 2v16l7-3.5 7 3.5V5a2 2 0 0 0-2-2z" />
    </svg>
  ),
  // A page with a pencil: what you write about the video.
  notes: (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M17.5 3.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 8.5-8.5z" />
    </svg>
  ),
  // Two speech bubbles, one behind the other: many people talking, where
  // Comments' single bubble is one at a time.
  chat: (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinejoin="round" d="M3 4h12v8H8l-5 4V4z" />
      <path strokeLinejoin="round" d="M18 8h3v12l-4-3h-7v-2" />
    </svg>
  ),
  ask: (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 2l1.9 5.2L19 9l-5.1 1.8L12 16l-1.9-5.2L5 9l5.1-1.8L12 2z" />
      <path d="M18.5 14l.85 2.3 2.15.7-2.15.7-.85 2.3-.85-2.3-2.15-.7 2.15-.7.85-2.3z" />
    </svg>
  ),
}

// How wide a moment's picture is in the panel's Chapters and Bookmarks tabs.
const PANEL_THUMB_W = 96

/**
 * A list of moments on the panel over the video, following the play head in a
 * box of its own — the transcript, the chapters, the bookmarks. Each row is a
 * time and a line, and seeks there on click.
 *
 * The transcript's rows are the page's, in the language picked there.
 * Searching and picking a language stay on the page's — the panel is for
 * reading along, and its column is too narrow to do either well.
 *
 * Following works as the page's transcript does: scrolling the active row out
 * of view stops it, and Sync to video (or clicking a row) starts it again.
 *
 * A row being written on (`editing` — a bookmark's note) shows its editor in
 * place of the line, and stops seeking until it's done.
 */
export const PanelRows = memo(function PanelRows({ rows, activeRow, onSeek, busy = false, follow = true, leading, trailing, line, editing, empty }: {
  /** `when` stands in for the time where a row is more than a moment — a
   *  passage's range — and `title` says what pressing it does, where that's
   *  more than seeking. */
  rows: { start: number; text: string; when?: string; title?: string }[]
  activeRow: number
  /** A row pressed: where it starts, and which row it is. */
  onSeek: (seconds: number, row: number) => void
  busy?: boolean
  /** Whether to follow the play head and offer Sync to video (off while searching). */
  follow?: boolean
  /** Something drawn ahead of a row's time — a bookmark's picture. */
  leading?: (i: number) => ReactNode
  /** Something to do to a row, beside it — a bookmark's remove button. */
  trailing?: (i: number) => ReactNode
  /** A row's line, drawn otherwise than as its plain text. */
  line?: (i: number) => ReactNode
  /** The row being written on, and what to write with. */
  editing?: { row: number; editor: ReactNode }
  /** What the tab says while it has no rows. */
  empty?: ReactNode
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const [following, setFollowing] = useState(true)
  // Centred in this box only — scrollIntoView would drag the page along too.
  const center = () => {
    const row = rowRef.current
    const box = boxRef.current
    if (!row || !box) return
    const delta = row.getBoundingClientRect().top - box.getBoundingClientRect().top
    box.scrollTo({ top: box.scrollTop + delta - (box.clientHeight - row.clientHeight) / 2 })
  }
  useEffect(() => { if (follow && following) center() }, [activeRow, following, follow])  // eslint-disable-line react-hooks/exhaustive-deps
  const onScroll = () => {
    const row = rowRef.current
    const box = boxRef.current
    if (!row || !box) return
    const r = row.getBoundingClientRect()
    const b = box.getBoundingClientRect()
    setFollowing(r.bottom > b.top && r.top < b.bottom)
  }
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={boxRef} onScroll={onScroll} className="h-full overflow-y-auto overscroll-contain px-1.5 pb-3">
        {rows.map((s, i) => (
          <div
            key={`${s.start}-${i}`}
            ref={i === activeRow ? rowRef : undefined}
            className={`flex items-start rounded-lg transition-colors ${
              i === activeRow ? 'bg-white/15' : 'hover:bg-white/10'
            }`}
          >
            {editing?.row === i ? (
              <div className="flex min-w-0 flex-1 gap-2 px-1.5 py-1">
                {leading?.(i)}
                <span className="shrink-0 pt-px font-mono text-(length:--panel-time) tabular-nums text-tint-3ea6ff">{s.when ?? formatTime(s.start)}</span>
                {editing.editor}
              </div>
            ) : (
              <button
                onClick={() => { setFollowing(true); onSeek(s.start, i) }}
                title={s.title}
                className="flex min-w-0 flex-1 gap-2 px-1.5 py-1 text-left"
              >
                {leading?.(i)}
                <span className="shrink-0 pt-px font-mono text-(length:--panel-time) tabular-nums text-tint-3ea6ff">{s.when ?? formatTime(s.start)}</span>
                <span className={`text-(length:--panel-body) leading-snug [overflow-wrap:anywhere] ${i === activeRow ? 'text-white' : 'text-shade-cc'}`}>
                  {line ? line(i) : s.text}
                </span>
              </button>
            )}
            {trailing?.(i)}
          </div>
        ))}
        {!rows.length && !busy && empty && (
          <p className="px-1.5 py-2 text-(length:--panel-body) leading-snug text-shade-aa">{empty}</p>
        )}
        {busy && <p className="px-1.5 py-2 text-xs text-shade-aa">{t('Translating…')}</p>}
      </div>
      {follow && !following && (
        <button
          onClick={() => setFollowing(true)}
          aria-label={t('Sync to video')}
          title={t('Sync to video')}
          className={`absolute bottom-3 right-3 ${FLOAT_BUTTON}`}
        >
          <SyncIcon />
        </button>
      )}
    </div>
  )
})

const PANEL_ROW_ACTION = 'flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-shade-aa transition-colors hover:bg-white/10 hover:text-white'

/** A mark's two buttons in the panel — a bookmark's, a passage's: write its
 *  note, and drop it. The pencil steps aside while the note is being written. */
function PanelMarkActions({ noted, writing, onWrite, removeLabel, onRemove }: {
  noted: boolean
  writing: boolean
  onWrite: () => void
  removeLabel: string
  onRemove: () => void
}) {
  return (
    <>
      {!writing && (
        <button
          onClick={onWrite}
          className={PANEL_ROW_ACTION}
          title={noted ? t('Edit note') : t('Add a note')}
          aria-label={noted ? t('Edit note') : t('Add a note')}
        >
          <span className="scale-[0.875]">{PENCIL_ICON}</span>
        </button>
      )}
      <button onClick={onRemove} className={PANEL_ROW_ACTION} title={removeLabel} aria-label={removeLabel}>
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </>
  )
}

/** A mark's line in the panel: its note as written, or else — dimmer, so the
 *  two read apart — what was found there. `aside` comes first, on a line of
 *  its own, as the bar menus put it: a passage that isn't looping. */
function markLine(note: string, found: string, aside?: string) {
  return (
    <>
      {aside && <span className="block text-xs text-shade-99">{aside}</span>}
      {note ? <span className="whitespace-pre-line">{note}</span> : <span className="opacity-60">{found}</span>}
    </>
  )
}

export default function WatchPage({ videoId, video, nextFilter = '', startAt, initialPanel, onChannelClick, onDownload, isDownloaded, hasLocalFile, downloadsKnown, rating = 'none', onRate }: Props) {
  const [meta, setMeta] = useState<VideoItem | null>(video ?? null)
  // The server knows nothing of this video and YouTube gave nothing for it.
  const [missing, setMissing] = useState(false)
  // Remember the rating when this video first opened so toggling Like locally
  // adjusts the displayed count by +1 / -1 without double-counting already-liked videos.
  const baseRatingRef = useRef<{ videoId: string; rating: 'like' | 'dislike' | 'none' }>({ videoId, rating })
  if (baseRatingRef.current.videoId !== videoId) {
    baseRatingRef.current = { videoId, rating }
  }
  const likeDelta = (rating === 'like' ? 1 : 0) - (baseRatingRef.current.rating === 'like' ? 1 : 0)
  const shownLikeCount = Math.max(0, (meta?.like_count ?? 0) + likeDelta)
  useDocumentTitle(
    meta?.youtube_id === videoId ? meta.title : missing ? t('Video unavailable') : null,
    TITLE_RANK.video,
    meta?.youtube_id === videoId ? meta.channel_thumbnail : null,
  )
  // Fetched separately and never stored server-side (see /api/feed/description).
  // Usually a cache hit: hovering the card already warmed it. The chapters come
  // with it — yt-dlp's reading of the description's timestamp list — and go on
  // our bar's track; over a bare embed, YouTube's own bar already shows them.
  const [description, setDescription] = useState('')
  const [chapters, setChapters] = useState<Chapter[]>([])
  const [infoTranslation, setInfoTranslation] = useState<
    { status: 'loading' } | { status: 'error' } | { status: 'done'; title?: string; description?: string } | null
  >(null)
  const [showInfoTranslated, setShowInfoTranslated] = useState(false)
  useEffect(() => {
    setInfoTranslation(null)
    setShowInfoTranslated(false)
  }, [videoId])
  // Whether it was a stream whose chat YouTube kept: what puts the Chat tab
  // on the panel. Read off the same extraction as the description.
  const [hasChat, setHasChat] = useState(false)
  // The chat floating over the video instead of in the panel, and where and
  // how it floats. Kept for this screen, like the panel's side: a stream after
  // this one opens its chat the same way.
  const [chatOverlay, setChatOverlay] = useState(loadChatOverlay)
  useEffect(() => { saveChatOverlay(chatOverlay) }, [chatOverlay])
  const chatFloats = hasChat && chatOverlay.on
  // 彈幕: the chat flying across the picture, on its own switch — it can fly
  // with the chat in the panel, floating, or nowhere else at all.
  const [danmaku, setDanmaku] = useState(loadDanmaku)
  useEffect(() => { saveDanmaku(danmaku) }, [danmaku])
  const danmakuFlies = hasChat && danmaku.on
  // For the once-bound key handler.
  const hasChatRef = useRef(hasChat)
  hasChatRef.current = hasChat
  const [embedError, setEmbedError] = useState(false)
  const [streamFallback, setStreamFallback] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const [streamInfo, setStreamInfo] = useState<{
    video_id: string
    duration: number
    tracks: Array<{ id: string; height: number; label: string; mime: string }>
    audio: { id: string; mime: string } | null
    audio_tracks?: Array<AudioTrackInfo & { mime: string }>
    progressive: boolean
  } | null>(null)
  const [streamTrackId, setStreamTrackId] = useState<string | null>(null)
  const [streamAudioTrackId, setStreamAudioTrackId] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const pendingSwitchRef = useRef<{ time: number; rate: number; wasPlaying: boolean } | null>(null)
  const pendingAudioSwitchRef = useRef<{ time: number; rate: number; wasPlaying: boolean; muted: boolean } | null>(null)
  // Tracks whether direct-stream playback should be running (true on autoplay
  // and user play, false only on explicit pause — never cleared by buffering).
  const streamWantsPlayRef = useRef(true)
  const streamStartupDoneRef = useRef(false)
  const [showSavePanel, setShowSavePanel] = useState(false)
  // Whether this video sits in any playlist, so the Save pill can say so.
  const [saved, setSaved] = useState(false)
  const saveRef = useRef<HTMLDivElement>(null)
  const saveMenu = usePopover()
  // Share's "Copied", for a moment after a press.
  const [linkCopied, setLinkCopied] = useState(false)
  const linkCopiedTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(linkCopiedTimer.current), [])
  // Pinned (default): the player holds its place and only the details below
  // scroll. Unpinned: the whole page scrolls, so a tall video can move away.
  const [pinned, setPinned] = useState(true)
  // Set by the stall watchdog when an unmuted autoplay gets blocked (it doesn't
  // error — it wedges on a buffering spinner). Flipping this recreates the
  // player muted, which always plays. Resets per video (overlay is keyed by id).
  const [forcedMuted, setForcedMuted] = useState(false)
  // Our own captions, rendered from the transcript so we control position/size
  // (the embed's are locked inside the iframe). `c` toggles them; curTime drives
  // the word-by-word reveal. Resets per video (the overlay is keyed by id).
  // Seed caption UI state from the persisted prefs (read once per mount).
  const prefsRef = useRef<CaptionPrefs | undefined>(undefined)
  if (!prefsRef.current) prefsRef.current = loadCaptionPrefs()
  const savedPrefs = prefsRef.current
  const [captions, setCaptions] = useState<Cue[] | null>(null)
  const [showCaptions, setShowCaptions] = useState(savedPrefs.on)
  const [curTime, setCurTime] = useState(0)
  const curTimeRef = useRef(0)
  curTimeRef.current = curTime
  const getCurrentTime = useCallback(() => curTimeRef.current, [])
  // Language switcher for our captions. `captionLangs` = what this video offers
  // (empty until fetched / when none); `captionLang` = the user's pick ('' =
  // native default); `activeLang` = the base code the backend actually served,
  // so the menu can tick the right row even when native resolved to a language.
  const [captionLangs, setCaptionLangs] = useState<{ code: string; label: string }[]>([])
  // The native track's code, reported by /caption-langs. It's the same answer
  // /captions gives as `activeLang`, but arrives a round-trip earlier — the menu
  // would otherwise wait for a caption track to download before it could tell
  // whether the source is already Chinese (i.e. whether to offer AI translation).
  const [nativeLang, setNativeLang] = useState('')
  const [captionLang, setCaptionLang] = useState(() => captionDefaults().lang)
  const [activeLang, setActiveLang] = useState<string | null>(null)
  // Locally generated captions, for a video YouTube has no track for at all.
  // `null` until we've asked. `supported` is false on a server without the
  // model installed, which is the only reason to hide the offer entirely.
  const [gen, setGen] = useState<GenState | null>(null)
  const genPoll = useRef<number | undefined>(undefined)
  const genTokenRef = useRef(0)
  // Dual subtitles: an optional SECOND track rendered stacked under the main one
  // (e.g. original + translation, for language learning). '' = none.
  const [captions2, setCaptions2] = useState<Cue[] | null>(null)
  const [captionLang2, setCaptionLang2] = useState(() => captionDefaults().lang2)
  const [activeLang2, setActiveLang2] = useState<string | null>(null)
  // A saved pick is only honoured on a video that actually offers that language.
  // Asking the backend for one it doesn't have gets YouTube's machine TRANSLATION
  // of some other track — which is how a video with no Japanese captions ended up
  // showing a Japanese transcript. The default itself is left alone: it still
  // applies to the next video that has it.
  const offersLang = (code: string) => captionLangs.some((l) => l.code === code)
  const effCaptionLang = !captionLang || !captionLangs.length || offersLang(captionLang) ? captionLang : ''
  const effCaptionLang2 = !captionLang2 || captionLang2 === AI_ZH || !captionLangs.length || offersLang(captionLang2)
    ? captionLang2
    : ''
  // AI translation is a slow LLM round-trip on a cache miss, so the menu shows
  // progress instead of looking broken.
  const [translating, setTranslating] = useState(false)
  // Translated sentences with the time span each covers, accumulated as playback
  // advances. Sparse: only what's been reached (plus the read-ahead) is translated.
  // `end` is where the next sentence starts (so a buffered stretch has no holes
  // for the lookahead to stop at); `until` is when this one's own lines end.
  const [aiSents, setAiSents] = useState<{ start: number; end: number; until?: number; text: string }[]>([])
  // One request at a time, so the 120ms play-head tick can't pile up duplicates.
  // A ref: this must not trigger a re-render.
  const aiBusy = useRef(false)
  const aiGenRef = useRef(0)
  const aiAbortRef = useRef<AbortController | null>(null)
  // Play-head positions already asked about, so an uncoverable one is tried once.
  const aiTried = useRef<Set<number>>(new Set())
  const aiErrorShown = useRef<string | null>(null)
  // Caption display mode: 'word' reveals word-by-word when the track carries
  // per-word timing (the default); 'sentence' stitches cues into whole sentences
  // and shows each at once, centered. Applies to both the main and second tracks.
  const [captionMode, setCaptionMode] = useState<'word' | 'sentence'>(savedPrefs.mode)
  // Where each track sits and how big they are. Kept apart from the language
  // picks: these say nothing about which track is showing, and the Reset below
  // puts only these back — losing your languages is not what "reset" should mean.
  const [captionPos, setCaptionPos] = useState<CaptionPos>(savedPrefs.pos)
  const [captionPos2, setCaptionPos2] = useState<CaptionPos>(savedPrefs.pos2)
  const [captionSize, setCaptionSize] = useState(savedPrefs.size)
  // Base codes observed to carry per-word timing (auto-caption tracks). A track only
  // reveals this once loaded, so we accumulate it and keep it for the video — that's
  // what lets the "word-by-word" variant show in BOTH columns, and even while the
  // track isn't the one currently displayed. Reset per video.
  const [wordSegLangs, setWordSegLangs] = useState<Set<string>>(() => new Set())
  const [showCaptionMenu, setShowCaptionMenu] = useState(false)
  const captionMenuRef = useRef<HTMLDivElement>(null)
  // The list of passages, opened from the loop button. Holds the chrome up the
  // same way the caption menu does — see chromeUp.
  const [showLoopMenu, setShowLoopMenu] = useState(false)
  const [showBookmarkMenu, setShowBookmarkMenu] = useState(false)
  const [showChapterMenu, setShowChapterMenu] = useState(false)
  // The bookmark, or the passage, whose note is being written in the panel, by id.
  const [notingBookmark, setNotingBookmark] = useState<number | null>(null)
  const [notingLoop, setNotingLoop] = useState<number | null>(null)
  // Opened by a tap rather than a hover: only then do the menus carry the row
  // that does what the button's click does — bookmark here, stop repeating —
  // a tap having opened the menu instead.
  const [bookmarkMenuByTap, setBookmarkMenuByTap] = useState(false)
  const [loopMenuByTap, setLoopMenuByTap] = useState(false)
  // The transcript panel beside the video's details — closed until asked for,
  // since it's a long read most visits don't want.
  // The right-hand panel holds one of two things at a time. A single state
  // rather than a boolean each, because they share the slot: opening one closes
  // the other, and `null` is the page back at its one-column shape.
  // Desktop (>= 768px, matching App.tsx's mobile boundary) keeps Info,
  // Comments, Transcript, and Ask AI exclusively in the video side panel,
  // leaving a slim title + metadata + actions header under the player.
  const [isDesktopViewport, setIsDesktopViewport] = useState(() => matchMedia('(min-width: 768px)').matches)
  useEffect(() => {
    const mq = matchMedia('(min-width: 768px)')
    const on = () => setIsDesktopViewport(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  const [sidePanel, setSidePanel] = useState<'transcript' | 'ask' | null>(initialPanel ?? null)
  const showTranscript = !isDesktopViewport && sidePanel === 'transcript'
  const showAsk = !isDesktopViewport && sidePanel === 'ask'
  // The left panel's two tabs: everything about the video, or its comments. A
  // tab rather than a section under the description, so reading the comments
  // doesn't start with scrolling past everything else. Back on Info for every
  // new video — see Comments.tsx for why the comments never stay open.
  const [detailsTab, setDetailsTab] = useState<'info' | 'comments'>('info')
  // Top or Newest, picked from the Comments pill itself once you're on that
  // tab — a second press on the tab you're already on has nothing else to do,
  // and it saves the comments a row of their own for two sort pills.
  const [commentSort, setCommentSort] = useState<CommentSort>('top')
  const [showSortMenu, setShowSortMenu] = useState(false)
  const sortRef = useRef<HTMLDivElement>(null)
  // The panel over the video (VideoPanel), from the button beside CC or `g`.
  // Off for every new video, like the Comments tab: left on, whatever it opens
  // on would be fetched for every video you opened after it. Each video starts
  // it on the tab Settings names; a tab picked on a video lasts for that video.
  // On desktop, an explicit `initialPanel` (e.g. a summary notification opening
  // Ask AI) opens the video side panel straight to that tab.
  const [panelOnVideo, setPanelOnVideo] = useState(() => Boolean(initialPanel && matchMedia('(min-width: 768px)').matches))
  // Shown for a look instead: the pointer rested on the middle of the video's
  // edge on the panel's side, and it goes again when the pointer leaves the
  // panel. Only the bar's button and `g` open it to stay.
  const [panelPeek, setPanelPeek] = useState(false)
  const panelOpen = panelOnVideo || panelPeek
  const peekTimer = useRef(0)
  const panelBoxRef = useRef<HTMLDivElement>(null)
  // Opened to stay, or closed: either way it's no longer a look.
  useEffect(() => { setPanelPeek(false) }, [panelOnVideo])
  const initialPanelTab = (): PanelTabKey => {
    if (initialPanel && matchMedia('(min-width: 768px)').matches) return initialPanel
    const def = videoPanelDefault()
    return def === 'comments' ? 'info' : def
  }
  const initialInfoSubTab = (): 'info' | 'comments' =>
    videoPanelDefault() === 'comments' ? 'comments' : 'info'
  const [panelTab, setPanelTab] = useState<PanelTabKey>(initialPanelTab)
  const [infoSubTab, setInfoSubTab] = useState<'info' | 'comments'>(initialInfoSubTab)
  const [infoSubKept, setInfoSubKept] = useState<('info' | 'comments')[]>([])
  const [marksSubTab, setMarksSubTab] = useState<'chapters' | 'bookmarks' | 'loops' | null>(null)
  // The panel's tabs opened so far on this video. Each stays mounted from its
  // first opening — hidden, not thrown away — so switching tabs or closing the
  // panel keeps where you'd scrolled to, the replies you'd opened, a half-typed
  // question. A new video starts over.
  const [panelKept, setPanelKept] = useState<PanelTabKey[]>([])
  const [panelSide, setPanelSide] = useState<PanelSide>(loadPanelSide)
  useEffect(() => {
    savePref(PANEL_SIDE_KEY, panelSide)
  }, [panelSide])
  useEffect(() => {
    setDetailsTab('info')
    setCommentSort('top')
    setShowSortMenu(false)
    setPanelOnVideo(Boolean(initialPanel && matchMedia('(min-width: 768px)').matches))
    setPanelPeek(false)
    setPanelTab(initialPanelTab())
    setInfoSubTab(initialInfoSubTab())
    setInfoSubKept([])
    setMarksSubTab(null)
    setPanelKept([])
  }, [videoId])
  const activeRowRef = useRef<HTMLButtonElement>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)
  // Whether the transcript still tracks the play head. Scrolling away turns it off
  // and raises the sync button; that button (or a row click) turns it back on.
  const [following, setFollowing] = useState(true)
  const [transcriptQuery, setTranscriptQuery] = useState('')
  // The transcript's own track, independent of the on-video captions: reading
  // along in one language while the video shows another is the whole point of
  // having both. '' follows whatever the caption switcher resolved to.
  const [transcriptLang, setTranscriptLang] = useState('')
  const [transcriptCues, setTranscriptCues] = useState<Cue[] | null>(null)
  // The AI-translated transcript, accumulated batch by batch across the whole video.
  const [aiTranscript, setAiTranscript] = useState<{ start: number; end: number; text: string }[]>([])
  const [aiTranscriptBusy, setAiTranscriptBusy] = useState(false)
  // Mirrors of the above for the walk below, which must not re-run when they change.
  const aiTranscriptRef = useRef<{ start: number; end: number; text: string }[]>([])
  aiTranscriptRef.current = aiTranscript
  const aiTranscriptDone = useRef(false)
  const [showTranscriptLangMenu, setShowTranscriptLangMenu] = useState(false)
  const transcriptLangRef = useRef<HTMLDivElement>(null)
  const [showPanelTranscriptLangMenu, setShowPanelTranscriptLangMenu] = useState(false)
  const panelTranscriptLangRef = useRef<HTMLDivElement>(null)
  // Transient volume HUD shown while adjusting with the keyboard, when our bar,
  // which shows the volume itself, is down.
  const [volHint, setVolHint] = useState<{ vol: number; muted: boolean } | null>(null)
  const volHintTimer = useRef<number | undefined>(undefined)
  const showVolHint = (vol: number, muted: boolean) => {
    setVolHint({ vol, muted })
    if (volHintTimer.current) window.clearTimeout(volHintTimer.current)
    volHintTimer.current = window.setTimeout(() => setVolHint(null), 900)
  }
  useEffect(() => () => { if (volHintTimer.current) window.clearTimeout(volHintTimer.current) }, [])
  const hostRef = useRef<HTMLDivElement>(null)
  // The player box wraps the iframe AND our overlays (HUD, captions). It is both the
  // fullscreen target — so the HUD is inside the fullscreen layer and the video
  // still fills the screen — and the keyboard-focus target, so our shortcut
  // handler owns the keyboard instead of the cross-origin iframe (which would
  // otherwise swallow its own key events, in fullscreen especially).
  const playerBoxRef = useRef<HTMLDivElement>(null)
  const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`

  // Share the preview volume: apply it to the watch player, follow live changes,
  // and mirror the player's own volume back so the value stays shared everywhere.
  const volume = useVolume()
  const volumeRef = useRef(volume)
  volumeRef.current = volume
  const playerRef = useRef<PlayerApi | null>(null)
  // The <video> for a downloaded file. Same-origin, so the range requests that
  // make seeking work go straight to the backend's FileResponse.
  const videoRef = useRef<HTMLVideoElement>(null)
  // A tab opened behind the one you're in holds its video until you come to it.
  const tabShown = useTabShown()
  const heldBack = useRef(!tabShown)
  useEffect(() => {
    if (!tabShown || !heldBack.current) return
    heldBack.current = false
    if (playerRef.current) playerRef.current.playVideo()
    else void videoRef.current?.play().catch(() => { /* autoplay policy */ })
  }, [tabShown])
  const localSrc = `/api/downloads/${videoId}/file`
  // Our control bar shows while the pointer is over the player (or it's paused).
  const [pointerOverPlayer, setPointerOverPlayer] = useState(false)
  // Whether the player is playing, polled below. Only used for the fade rule.
  const [playing, setPlaying] = useState(false)
  // Instant non-Spaces fullscreen in the Mac app (bypasses Chromium's HTML5
  // fullscreen API, which triggers macOS's slow Spaces animation).
  const [instantFull, setInstantFull] = useState(false)
  const instantFullRef = useRef(false)
  const setInstantFullscreen = useCallback((next: boolean) => {
    const app = desktopApp()
    if (!app?.setVideoFullscreen) return false
    instantFullRef.current = next
    setInstantFull(next)
    void app.setVideoFullscreen(next).catch(() => {})
    return true
  }, [])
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
  // Fullscreen OUR box, not the video/iframe — see the `f` shortcut for why.
  const toggleFullscreen = () => {
    if (desktopApp()?.setVideoFullscreen) {
      setInstantFullscreen(!instantFullRef.current)
      return
    }
    if (document.fullscreenElement) document.exitFullscreen()
    else playerBoxRef.current?.requestFullscreen?.()
  }
  // Chromium can leave an element with `container-type: inline-size` +
  // `aspect-ratio` holding its stale fullscreen height after leaving the top
  // layer, pushing the info strip under the video out of view. Resetting
  // containerType across a forced reflow guarantees the player snaps back.
  useEffect(() => {
    let raf = 0
    const relayout = () => {
      const box = playerBoxRef.current
      if (!box || document.fullscreenElement) return
      box.style.containerType = 'normal'
      void box.offsetHeight
      box.style.containerType = 'inline-size'
    }
    const onFsChange = () => {
      if (document.fullscreenElement) return
      relayout()
      raf = requestAnimationFrame(relayout)
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      cancelAnimationFrame(raf)
    }
  }, [])
  // Which source we're playing. Chosen ONCE, the moment the downloads list is
  // known, and never revisited: swapping players mid-playback would drop the
  // video back to zero, so a download that finishes while you watch applies the
  // next time you open it.
  //
  // The wait matters on a cold load of /watch/:id, where the list is still in
  // flight when the overlay mounts: without it we'd read "not downloaded",
  // build the YouTube embed, and leave a downloaded video playing from YouTube.
  // Neither player exists until then — a frame of black beats the wrong one.
  const [playLocal, setPlayLocal] = useState(downloadsKnown && hasLocalFile)
  const [sourceChosen, setSourceChosen] = useState(downloadsKnown)
  useEffect(() => {
    if (!downloadsKnown || sourceChosen) return
    setPlayLocal(hasLocalFile)
    setSourceChosen(true)
  }, [downloadsKnown, sourceChosen, hasLocalFile])

  // Jump to a description timestamp and play from there.
  const seekTo = useCallback((seconds: number) => {
    const p = playerRef.current
    if (!p) return
    p.seekTo(seconds, true)
    p.playVideo()
  }, [])

  // Bookmarks (`b`) and the A–B repeat loop (`[`, `]`, `\`). Owns its own key
  // handler and drives the player through the same PlayerApi as everything else
  // here, so it works over the embed and over a downloaded file alike.
  const marks = usePlayerMarks(videoId, playerRef)
  const marksRef = useRef(marks)
  marksRef.current = marks

  // Our chrome — the control bar over a local file, and the caption button and
  // mark rail over the embed — goes away after a few seconds of stillness,
  // the way a player's does. Leaving the player was the only signal at first,
  // which is no signal at all in FULLSCREEN: the player is the whole screen, so
  // the pointer never leaves it and the chrome sat there forever.
  //
  // Stillness is measured from the last mouse move over the player or shortcut
  // key pressed. A cross-origin iframe keeps its own mouse events, so movement
  // over the EMBED is caught by a sheet laid over it while the chrome is down
  // (see the render) — without that, moving the pointer brought YouTube's
  // controls back and left ours hidden.
  const CHROME_IDLE_MS = 3000
  const activityAt = useRef(Date.now())
  const wakeChrome = () => { activityAt.current = Date.now() }
  // The bar follows the cursor and nothing else — see hooks/focusMode. Read
  // through a ref as well, because the key handler is bound once and would
  // otherwise keep answering with whatever this was when the page opened.
  const focusMode = useFocusMode()
  const focusModeRef = useRef(focusMode)
  focusModeRef.current = focusMode
  const [chromeIdle, setChromeIdle] = useState(false)
  useEffect(() => {
    // Cheaper than it looks: setting state to the value it already holds doesn't
    // re-render, so this is two renders per idle/active transition, not 2.5/s.
    const id = window.setInterval(
      () => setChromeIdle(Date.now() - activityAt.current > CHROME_IDLE_MS),
      400
    )
    return () => window.clearInterval(id)
  }, [])
  // Awake while the pointer is on the player and moving, and whenever playback
  // isn't running — a paused player keeps its controls, like every other one.
  // Except in focus mode, which drops that second rule with the first: there
  // the pointer is the only thing that raises the bar, so pausing to look at
  // something leaves the picture alone.
  const chromeAwake = (pointerOverPlayer && !chromeIdle) || (!playing && !focusMode)
  // An open caption menu pins the chrome up wherever the chrome lives. It would
  // be absurd for a button to fade out from under the menu it opened — and with
  // our own bar the menu goes with it, so the menu faded out from under the
  // pointer that was working it.
  const chromeUp = chromeAwake || showCaptionMenu || showLoopMenu || showBookmarkMenu || showChapterMenu

  const playStream = !playLocal && streamFallback === 'ready' && Boolean(streamInfo && streamTrackId)
  const useNativeVideo = playLocal || playStream
  const nativeVideoSrc = playLocal
    ? localSrc
    : (playStream ? `/api/feed/stream/${videoId}/media/${streamTrackId}` : '')
  const activeStreamAudioId = streamAudioTrackId ?? streamInfo?.audio?.id ?? null
  const streamAudioSrc = playStream && activeStreamAudioId
    ? `/api/feed/stream/${videoId}/media/${activeStreamAudioId}`
    : null

  // Reset fallback stream state when switching videos.
  useEffect(() => {
    setEmbedError(false)
    setStreamFallback('idle')
    setStreamInfo(null)
    setStreamTrackId(null)
    setStreamAudioTrackId(null)
    pendingSwitchRef.current = null
    pendingAudioSwitchRef.current = null
    streamWantsPlayRef.current = true
    streamStartupDoneRef.current = false
  }, [videoId])

  // Fetch direct byte-range stream tracks automatically when YouTube's embed
  // refuses playback (e.g. error 101 / 150: uploader disabled embedding).
  useEffect(() => {
    if (streamFallback !== 'loading' || playLocal) return
    const controller = new AbortController()
    apiFetch(`/api/feed/stream/${videoId}`, { signal: controller.signal, quiet: true })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data) => {
        if (controller.signal.aborted) return
        const tracks = Array.isArray(data?.tracks) ? data.tracks : []
        if (!tracks.length) {
          setStreamFallback('failed')
          setEmbedError(true)
          return
        }
        const minPref = getMinQualityPref()
        let chosen = tracks[0]
        if (minPref === 'auto' || minPref === 'hd720') {
          const cap1080 = tracks.find((tr: { height: number }) => tr.height <= 1080)
          if (cap1080) chosen = cap1080
        }
        const audioTracks: Array<AudioTrackInfo & { mime: string }> = Array.isArray(data?.audio_tracks) ? data.audio_tracks : []
        const prefAudio = pickPreferredAudioTrack(audioTracks, resolvedAudioLang(metaRef.current?.channel_id))
        setStreamInfo(data)
        setStreamTrackId(chosen.id)
        setStreamAudioTrackId(prefAudio?.id ?? data?.audio?.id ?? null)
        setStreamFallback('ready')
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setStreamFallback('failed')
        setEmbedError(true)
      })
    return () => controller.abort()
  }, [videoId, streamFallback, playLocal])

  // Keep split video + audio elements tightly synchronized during direct-stream playback.
  useEffect(() => {
    if (!streamAudioSrc) return
    const vid = videoRef.current
    const aud = audioRef.current
    if (!vid || !aud) return
    vid.muted = true
    let waitingForAudio = false

    const playAudioSafe = () => {
      if (Math.abs(aud.currentTime - vid.currentTime) > 0.15) aud.currentTime = vid.currentTime
      aud.playbackRate = vid.playbackRate
      void aud.play().catch((err: unknown) => {
        if ((err as { name?: string })?.name === 'NotAllowedError') {
          aud.muted = true
          void aud.play().catch(() => {})
        }
      })
    }
    const startBothIfReady = () => {
      if (!streamWantsPlayRef.current || !tabShown) return
      if (vid.readyState < 2 || aud.readyState < 2) return
      waitingForAudio = false
      aud.muted = false
      aud.volume = Math.max(0, Math.min(1, volumeRef.current / 100))
      aud.currentTime = vid.currentTime
      aud.playbackRate = vid.playbackRate
      if (vid.paused) void vid.play().catch(() => {})
      if (aud.paused) playAudioSafe()
    }
    const onVidPlay = () => {
      streamWantsPlayRef.current = true
      waitingForAudio = false
      if (aud.readyState >= 2) playAudioSafe()
    }
    const onVidPause = () => {
      if (!waitingForAudio) {
        if (!vid.ended) streamWantsPlayRef.current = false
        aud.pause()
      }
    }
    const onVidWaiting = () => {
      if (!waitingForAudio) aud.pause()
    }
    const onVidPlaying = () => {
      waitingForAudio = false
      if (aud.readyState >= 2) playAudioSafe()
    }
    const onVidCanPlay = () => {
      if (vid.paused) startBothIfReady()
    }
    const onVidSeeked = () => {
      if (Math.abs(aud.currentTime - vid.currentTime) > 0.05) aud.currentTime = vid.currentTime
      if (!vid.paused && aud.paused && aud.readyState >= 2) playAudioSafe()
    }
    const onVidRate = () => { aud.playbackRate = vid.playbackRate }
    const onVidTime = () => {
      if (!vid.paused && !aud.paused && Math.abs(aud.currentTime - vid.currentTime) > 0.12) {
        aud.currentTime = vid.currentTime
      }
    }
    const onAudWaiting = () => {
      // Only pause video for genuine audio starvation — never during startup or seeks,
      // and never let onVidWaiting pause audio back (which would deadlock both).
      if (!vid.paused && !vid.seeking && aud.readyState < 3) {
        waitingForAudio = true
        vid.pause()
      }
    }
    const onAudReady = () => {
      if (waitingForAudio) {
        waitingForAudio = false
        aud.currentTime = vid.currentTime
        aud.playbackRate = vid.playbackRate
        void vid.play().catch(() => {})
        playAudioSafe()
      } else if (vid.paused) {
        startBothIfReady()
      } else if (aud.paused) {
        playAudioSafe()
      }
    }

    vid.addEventListener('play', onVidPlay)
    vid.addEventListener('pause', onVidPause)
    vid.addEventListener('waiting', onVidWaiting)
    vid.addEventListener('playing', onVidPlaying)
    vid.addEventListener('canplay', onVidCanPlay)
    vid.addEventListener('seeked', onVidSeeked)
    vid.addEventListener('ratechange', onVidRate)
    vid.addEventListener('timeupdate', onVidTime)
    aud.addEventListener('waiting', onAudWaiting)
    aud.addEventListener('canplay', onAudReady)
    aud.addEventListener('canplaythrough', onAudReady)
    aud.addEventListener('playing', onAudReady)

    // In case both elements already reached readyState >= 2 before effect mounted.
    startBothIfReady()

    return () => {
      vid.removeEventListener('play', onVidPlay)
      vid.removeEventListener('pause', onVidPause)
      vid.removeEventListener('waiting', onVidWaiting)
      vid.removeEventListener('playing', onVidPlaying)
      vid.removeEventListener('canplay', onVidCanPlay)
      vid.removeEventListener('seeked', onVidSeeked)
      vid.removeEventListener('ratechange', onVidRate)
      vid.removeEventListener('timeupdate', onVidTime)
      aud.removeEventListener('waiting', onAudWaiting)
      aud.removeEventListener('canplay', onAudReady)
      aud.removeEventListener('canplaythrough', onAudReady)
      aud.removeEventListener('playing', onAudReady)
    }
  }, [streamAudioSrc, streamTrackId, tabShown])

  const handleSelectStreamTrack = useCallback((nextId: string) => {
    if (nextId === streamTrackId) return
    const el = videoRef.current
    if (el) {
      pendingSwitchRef.current = {
        time: el.currentTime,
        rate: el.playbackRate,
        wasPlaying: !el.paused,
      }
    }
    setStreamTrackId(nextId)
  }, [streamTrackId])

  const handleSelectStreamAudioTrack = useCallback((track: AudioTrackInfo) => {
    if (track.id === activeStreamAudioId) return
    const el = videoRef.current
    const aud = audioRef.current
    if (el) {
      pendingAudioSwitchRef.current = {
        time: el.currentTime,
        rate: el.playbackRate,
        wasPlaying: !el.paused,
        muted: aud ? aud.muted : false,
      }
    }
    setStreamAudioTrackId(track.id)
    const chId = metaRef.current?.channel_id
    if (chId) {
      saveChannelAudioLang(chId, track.isOriginal ? '' : baseAudioLang(track.lang))
    }
  }, [activeStreamAudioId])

  // Whether the controls under the video are OURS — either because it's a file
  // or direct stream we play ourselves, or because we turned YouTube's off. The
  // caption button and open-on-YouTube sit in that bar's button row when it's
  // ours, and float over the embed's own chrome when it isn't.
  const ownBar = useNativeVideo || EMBED_OWN_CONTROLS
  // Whether our bar is up, as it reports (it adds its own rules: paused, an
  // open speed menu). The speed badge, set to Briefly, shows with it.
  const [barShown, setBarShown] = useState(true)
  // The speed keys (lib/speedKeys.ts) read it from a once-bound listener.
  const playLocalRef = useRef(useNativeVideo)
  playLocalRef.current = useNativeVideo
  const [hold] = useState(() => holdKeys(() => {
    const p = playerRef.current
    if (!p) return null
    return {
      rate: () => p.getPlaybackRate?.() ?? 1,
      setRate: (r: number) => p.setPlaybackRate?.(r),
      seekBy: (s: number) => p.seekTo(Math.max(0, p.getCurrentTime() + s), true),
      range: playLocalRef.current ? FILE_RANGE : EMBED_RANGE,
    }
  }))

  // Back to top, for both tabs. WHAT scrolls the details depends on the layout —
  // the details pane while pinned, the left column when a transcript fills the
  // pane beside it, the whole overlay unpinned — so rather than track that, it
  // listens for any scroll (scroll doesn't bubble; capture sees it) and keeps
  // the one whose box holds the left column. Unrelated scrollers, like the
  // transcript's own list, don't contain it and are ignored.
  const detailsRef = useRef<HTMLDivElement>(null)
  const detailsScroller = useRef<HTMLElement | null>(null)
  const [showToTop, setShowToTop] = useState(false)
  // Whether the pinned stack — the Info / Comments switch and the actions —
  // has left its place and floats over the scrolled column: the cue for a
  // shadow, so it reads as on top, and for its labels to give way to icons.
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    const onScroll = (e: Event) => {
      const box = e.target
      if (!(box instanceof HTMLElement) || !detailsRef.current || !box.contains(detailsRef.current)) return
      detailsScroller.current = box
      setStuck(detailsRef.current.getBoundingClientRect().top < box.getBoundingClientRect().top)
      // About a screen down: before that the top is still in reach by eye.
      setShowToTop(box.scrollTop > box.clientHeight * 0.8)
    }
    document.addEventListener('scroll', onScroll, true)
    return () => document.removeEventListener('scroll', onScroll, true)
  }, [])

  /* Not `behavior: 'smooth'`: the browser paces that by distance, so from deep
   * in a long comment thread it crawls for a second or more. This takes the
   * same quarter-second from anywhere, easing out so it lands softly. */
  const scrollDetailsToTop = () => {
    const box = detailsScroller.current
    if (!box) return
    const from = box.scrollTop
    if (!from) return
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { box.scrollTop = 0; return }
    const start = performance.now()
    const step = (now: number) => {
      const p = Math.min(1, (now - start) / 250)
      box.scrollTop = from * (1 - p) ** 3
      if (p < 1) requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }

  /* Below lg the transcript and Ask AI get no column of their own — the right
   * panel stacks under everything, a long scroll away on a phone. There they
   * become tabs of the switch instead, beside Info and Comments, and open in
   * the details column in their place. Viewport, not container: lg is where
   * the panel's own column comes and goes. */
  const [panelsAsTabs, setPanelsAsTabs] = useState(() => !matchMedia('(min-width: 1024px)').matches)
  useEffect(() => {
    const mq = matchMedia('(min-width: 1024px)')
    const on = () => setPanelsAsTabs(!mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])

  /* The actions after Save, in the order they're shown: Transcript, Ask AI,
   * Share, Download. */
  type Action = {
    key: string
    label: string
    icon: React.ReactNode
    active?: boolean
    disabled?: boolean
    onClick: () => void
  }
  const hasCaptions = !!captions?.length
  // The open panel when it's showing as a tab (see panelsAsTabs), and so the
  // tab that's lit: an open panel stands in for Info or Comments until you
  // pick one of them again.
  const tabbedPanel = panelsAsTabs && hasCaptions ? sidePanel : null
  const activeTab: DetailsTab = tabbedPanel ?? detailsTab
  // The panel's tab as shown. Transcript and Ask read the captions, so once a
  // video turns out to have none, a panel set to open on either opens on Info
  // — the one tab that costs nothing to show. While the captions are still on
  // their way it waits on the tab it was asked for rather than flashing past
  // another (and, if that were Comments, fetching them for nothing). Chapters
  // is only ever picked once they've arrived, so it falls back only if the
  // video had none after all.
  const activeMarksSubTab: 'chapters' | 'bookmarks' | 'loops' =
    marksSubTab === 'chapters' ? (chapters.length ? 'chapters' : 'bookmarks')
      : marksSubTab ?? (chapters.length ? 'chapters' : 'bookmarks')
  const panelTabShown: PanelTabKey =
    (panelTab === 'transcript' && captions !== null && !hasCaptions)
      || (panelTab === 'chat' && !hasChat)
      ? 'info' : panelTab
  const panelShows = (tab: PanelTabKey) => panelOpen && panelTabShown === tab
  // Kept once shown. Read as "kept, or showing now" so a tab's first render
  // doesn't wait a frame for the effect that records it.
  const panelKeeps = (tab: PanelTabKey) => panelKept.includes(tab) || panelShows(tab)
  const infoSubKeeps = (sub: 'info' | 'comments') => infoSubKept.includes(sub) || (panelShows('info') && infoSubTab === sub)
  useEffect(() => {
    if (panelOpen && !panelKept.includes(panelTabShown)) setPanelKept((k) => [...k, panelTabShown])
  }, [panelOpen, panelTabShown])  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (panelShows('info') && !infoSubKept.includes(infoSubTab)) setInfoSubKept((k) => [...k, infoSubTab])
  }, [panelOpen, panelTabShown, infoSubTab])  // eslint-disable-line react-hooks/exhaustive-deps
  // Every tab, whatever the page's own switch holds at this width. Info holds
  // Info and Comments under subtabs; Bookmarks holds Chapters (when the video
  // has any), Bookmarks, and Repeat under subtabs; Notes is always there.
  // Chat comes only on a finished stream whose chat was kept; Transcript and
  // Ask go once the video turns out to have no captions.
  const marksTabLabel = chapters.length ? t('Chapters, Bookmarks & Repeat') : t('Bookmarks & Repeat')
  const panelTabs: { key: PanelTabKey; label: string; icon: ReactNode }[] = [
    { key: 'info', label: t('Info & Comments'), icon: TAB_ICONS.info },
    { key: 'bookmarks', label: marksTabLabel, icon: TAB_ICONS.bookmarks },
    { key: 'notes', label: t('Notes'), icon: TAB_ICONS.notes },
    ...(hasChat ? [{ key: 'chat' as const, label: t('Chat'), icon: TAB_ICONS.chat }] : []),
    ...(captions === null || hasCaptions ? [
      { key: 'transcript' as const, label: t('Transcript'), icon: TAB_ICONS.transcript },
    ] : []),
    { key: 'ask', label: t('Ask AI'), icon: TAB_ICONS.ask },
  ]
  // One fetch for both places the comments show: quietly prefetches the fast
  // top-40 pass once the tab is visible and metadata + captions have settled,
  // while deferring the slower replies walk until Comments is actually opened.
  const commentsFeed = useComments(
    videoId,
    commentSort,
    (!isDesktopViewport && activeTab === 'comments') || (panelShows('info') && infoSubTab === 'comments'),
    tabShown && Boolean(meta) && captions !== null,
  )
  // Likewise the transcript: its rows, and the play-head tick that moves its
  // highlight, are wanted while either place shows it.
  const transcriptWanted = showTranscript || panelShows('transcript')
  // And the play head, for whichever list of moments is showing.
  const timeWanted = transcriptWanted
    || (panelShows('bookmarks') && (activeMarksSubTab === 'chapters' || activeMarksSubTab === 'bookmarks'))
    || panelShows('chat')
    || chatFloats
  // One fetch of the chat replay for every place it shows.
  const chatFeed = useChatReplay(videoId, hasChat && (panelShows('chat') || chatFloats || danmakuFlies))
  const desktopPanelActions: Action[] = !meta ? [] : [
    {
      key: 'ask',
      label: t('Ask AI'),
      icon: (
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M12 2l1.9 5.2L19 9l-5.1 1.8L12 16l-1.9-5.2L5 9l5.1-1.8L12 2z" />
          <path d="M18.5 14l.85 2.3 2.15.7-2.15.7-.85 2.3-.85-2.3-2.15-.7 2.15-.7.85-2.3z" />
        </svg>
      ),
      active: panelShows('ask'),
      onClick: () => {
        if (panelShows('ask')) { setPanelOnVideo(false); setPanelPeek(false) }
        else { setPanelTab('ask'); setPanelOnVideo(true) }
      },
    },
    {
      key: 'notes',
      label: t('Notes'),
      icon: (
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M17.5 3.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 8.5-8.5z" />
        </svg>
      ),
      active: panelShows('notes'),
      onClick: () => {
        if (panelShows('notes')) { setPanelOnVideo(false); setPanelPeek(false) }
        else { setPanelTab('notes'); setPanelOnVideo(true) }
      },
    },
  ]
  const videoActions: Action[] = !meta ? [] : [
    // Share copies the video's own link, from its start: the moment you're at
    // is what "Open on YouTube" carries, and a link to send isn't about that.
    {
      key: 'share',
      label: linkCopied ? t('Copied') : t('Share'),
      icon: linkCopied ? (
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      ) : (
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M14 5l7 7-7 7M21 12H9a6 6 0 00-6 6v1" />
        </svg>
      ),
      onClick: () => {
        void navigator.clipboard.writeText(youtubeUrl).then(() => {
          setLinkCopied(true)
          window.clearTimeout(linkCopiedTimer.current)
          linkCopiedTimer.current = window.setTimeout(() => setLinkCopied(false), 1500)
        })
      },
    },
    {
      key: 'download',
      label: isDownloaded ? t('Downloaded') : t('Download'),
      icon: isDownloaded ? (
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      ) : (
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" />
        </svg>
      ),
      disabled: isDownloaded,
      onClick: () => onDownload(meta),
    },
  ]
  const actions: Action[] = !meta ? [] : [
    ...(hasCaptions && !panelsAsTabs ? [
      {
        key: 'transcript',
        label: t('Transcript'),
        icon: (
          <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h10" />
          </svg>
        ),
        active: showTranscript,
        onClick: () => setSidePanel((v) => (v === 'transcript' ? null : 'transcript')),
      },
      {
        // Same gate as the transcript: the answers are read off the captions.
        key: 'ask',
        label: t('Ask AI'),
        // The sparkle every product uses for "a model did this". A speech
        // bubble would read as chat with a person, and it isn't one.
        icon: (
          <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M12 2l1.9 5.2L19 9l-5.1 1.8L12 16l-1.9-5.2L5 9l5.1-1.8L12 2z" />
            <path d="M18.5 14l.85 2.3 2.15.7-2.15.7-.85 2.3-.85-2.3-2.15-.7 2.15-.7.85-2.3z" />
          </svg>
        ),
        active: showAsk,
        onClick: () => setSidePanel((v) => (v === 'ask' ? null : 'ask')),
      },
    ] : []),
    ...videoActions,
  ]
  /* The whole stack carries its labels or none of it does, switch and actions
   * alike, and it carries them while the labelled stack still leaves ~220px of
   * title beside it (the header wraps around the stack) — icons below that and
   * whenever you've scrolled. So the breakpoint is set by the wider row, which
   * depends on what the rows hold rather than on whether there are captions:
   *   actions  Save, Share, Download ~322px;  + Transcript, Ask AI ~559px
   *   switch   two tabs + pin ~319px;  four tabs + pin ~439px
   * With captions on a wide screen that's the five actions, 50rem; below lg
   * the four tabs, 42rem; without captions the three actions, 35rem. Icons are
   * always enough: five are a 212px row. Written out whole, since Tailwind only
   * generates the classes it can find in the source. */
  const labelled = hasCaptions && !panelsAsTabs
    ? { pill: 'w-9 @min-[50rem]:w-auto @min-[50rem]:px-3.5', text: 'hidden @min-[50rem]:inline' }
    : hasCaptions
      ? { pill: 'w-9 @min-[42rem]:w-auto @min-[42rem]:px-3.5', text: 'hidden @min-[42rem]:inline' }
      : { pill: 'w-9 @min-[35rem]:w-auto @min-[35rem]:px-3.5', text: 'hidden @min-[35rem]:inline' }

  /* Switching from the floating switch, deep in one tab, lands at the top of
   * the other — not at whatever depth the first one had reached, which in the
   * new tab means nothing. Back to where the column starts, not the page: a
   * player scrolled out of view unpinned stays out of view. */
  const switchTab = (tab: DetailsTab) => {
    if (tab === 'transcript' || tab === 'ask') setSidePanel(tab)
    else {
      setDetailsTab(tab)
      if (tabbedPanel) setSidePanel(null)
    }
    const box = detailsScroller.current
    const col = detailsRef.current
    if (!box || !col) return
    const above = box.getBoundingClientRect().top - col.getBoundingClientRect().top
    if (above > 0) box.scrollTop -= above
  }

  // The shape of the header the pinned stack covers: its two rows, the switch
  // and the actions, each as wide as it is. Measured at rest only: scrolled,
  // the actions shrink to icons, and the header following them would reflow
  // the page under the reader's scroll.
  const floatRef = useRef<HTMLDivElement>(null)
  const [floatBox, setFloatBox] = useState({ w1: 0, h1: 0, w2: 0, h2: 0 })
  const stuckRef = useRef(false)
  stuckRef.current = stuck
  const hasActions = !!meta
  useEffect(() => {
    const el = floatRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const [row1, row2] = Array.from(el.children) as HTMLElement[]
    const ro = new ResizeObserver(() => {
      if (stuckRef.current || !row1) return
      setFloatBox({
        w1: row1.offsetWidth,
        h1: row1.offsetHeight,
        w2: row2?.offsetWidth ?? 0,
        // The gap between the rows included, so the second starts where it does.
        h2: row2 ? el.offsetHeight - row1.offsetHeight : 0,
      })
    })
    for (const row of [row1, row2]) if (row) ro.observe(row)
    return () => ro.disconnect()
  // The actions row arrives with the video's details.
  }, [hasActions])

  // Close the comments' sort menu on an outside click.
  useEffect(() => {
    if (!showSortMenu) return
    const onDown = (e: MouseEvent) => {
      if (sortRef.current && !sortRef.current.contains(e.target as Node)) setShowSortMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showSortMenu])

  // Is the video in a playlist? Re-asked whenever one changes, which covers
  // the popover's own toggles as well as edits made on the Playlists page.
  useEffect(() => {
    if (!videoId) return
    let alive = true
    const ask = () => {
      apiFetch(`/api/playlists/containing/${videoId}`)
        .then((r) => (r.ok ? r.json() : []))
        .then((ids: number[]) => { if (alive) setSaved(ids.length > 0) })
        .catch(() => { /* the pill just stays as it is */ })
    }
    ask()
    window.addEventListener('playlists-changed', ask)
    return () => { alive = false; window.removeEventListener('playlists-changed', ask) }
  }, [videoId])

  // Close the save-to-playlist popover on an outside click.
  useEffect(() => {
    if (!showSavePanel) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (saveRef.current && !saveRef.current.contains(target) && !saveMenu.contains(target)) setShowSavePanel(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showSavePanel])

  // Show whatever we arrived with instantly, then enrich from the endpoint
  // (description + fresh stats). On a cold load `video` is null and this is the
  // only source of metadata.
  useEffect(() => {
    setMeta(video ?? null)
    setMissing(false)
    let cancelled = false
    apiFetch(`/api/feed/video/${videoId}`)
      .then((r) => r.json())
      .then((d: VideoItem) => {
        if (cancelled) return
        if (!d?.youtube_id) { setMissing(!video); return }
        setMeta(d)
        // A channel outside the catalog whose count was never learned: asked
        // once, and kept by the server for its other videos.
        if (d.channel_subscribers !== null || !d.channel_id) return
        return apiFetch(`/api/feed/channel-subscribers/${d.channel_id}`, { quiet: true })
          .then((r) => (r.ok ? r.json() : null))
          .then((s) => {
            if (cancelled || typeof s?.subscribers !== 'number') return
            setMeta((m) => (m?.youtube_id === d.youtube_id ? { ...m, channel_subscribers: s.subscribers } : m))
          })
      })
      .catch(() => { /* keep the card metadata / minimal chrome */ })
    return () => { cancelled = true }
  }, [videoId, video])

  // ── Watch history ─────────────────────────────────────
  // Where we left off last time, fetched in parallel with the player's own
  // startup; `resumeAt` stays null until we know, so the seek effect below can
  // tell "not loaded yet" from "start at 0".
  const [resumeAt, setResumeAt] = useState<number | null>(null)
  // Bumped every time a player becomes ready. The seek below keys off it rather
  // than firing once for the life of the page, because the embed can be REBUILT
  // under us: a blocked unmuted autoplay is replaced by a muted player, and that
  // one starts at 0 with the old seek already spent. One-shot resume meant the
  // rebuilt player kept the position only when no rebuild happened — which is
  // why a refresh (no gesture, so muted from the first build) always worked.
  const [playerGen, setPlayerGen] = useState(0)
  const resumedForRef = useRef(-1)
  // Read once, on mount. App strips `?t=` from the URL as soon as it's handed
  // over, and this component is keyed by video id so a different video gets a
  // fresh instance — between them, "start here" can't be applied twice.
  const startAtRef = useRef(startAt)
  useEffect(() => {
    // An explicit `?t=` came from something that already knew the position —
    // the extension's watch-page button, handing over where YouTube had got to.
    // It's an instruction rather than a guess, so it beats stored history and
    // skips the near-the-end rule below: landing on the credits is exactly what
    // you asked for if that's where you were.
    const handoff = startAtRef.current
    if (handoff !== null && handoff !== undefined) {
      setResumeAt(handoff)
      return
    }

    let cancelled = false
    apiFetch(`/api/history/${videoId}`, { quiet: true })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return
        const pos = Number(d?.position_seconds) || 0
        const dur = Number(d?.duration_seconds) || 0
        // Don't drop someone back onto the credits: a finished video (or one
        // stopped within RESUME_TAIL_SEC of the end) restarts from the top.
        const resumable = pos > RESUME_MIN_SEC && !(dur > 0 && dur - pos <= RESUME_TAIL_SEC)
        setResumeAt(resumable ? pos : 0)
      })
      .catch(() => setResumeAt(0))
    return () => { cancelled = true }
  }, [videoId])

  // Seek once per player, as soon as BOTH the position and a ready player exist
  // — either can land first. `playerGen` is the ready signal from out here, so
  // a player replaced later gets its own seek and a position that arrived late
  // still finds the player waiting.
  useEffect(() => {
    if (resumeAt === null || playerGen === 0) return
    if (resumedForRef.current === playerGen) return
    resumedForRef.current = playerGen
    if (resumeAt === 0) return
    playerRef.current?.seekTo(resumeAt, true)

    // …and then check it took. A seek issued at `onReady` can be thrown away by
    // the player's own startup, and a LIVE player is where that actually bites:
    // it puts itself at the broadcast's edge the moment playback really begins,
    // so a resume that lands first is simply gone — and on a stream that's an
    // hour from where you paused, not the few seconds a recording would cost.
    // So wait for playback to genuinely start, and if the position isn't near
    // where we asked for, ask once more.
    let tries = 0
    const id = window.setInterval(() => {
      const p = playerRef.current
      // 1 = PLAYING. Give up rather than watch a player that never starts —
      // a blocked autoplay is about to rebuild it anyway, and the rebuild
      // brings its own generation and its own seek.
      if (!p || ++tries > RESUME_CONFIRM_TRIES) { window.clearInterval(id); return }
      if (p.getPlayerState() !== 1) return
      window.clearInterval(id)
      // Deliberately a wide window: playback has moved on by however long it
      // took to start. This is telling "the seek landed" from "the seek
      // vanished", not measuring anything.
      if (Math.abs(p.getCurrentTime() - resumeAt) > RESUME_CONFIRM_SEC) p.seekTo(resumeAt, true)
    }, 250)
    return () => window.clearInterval(id)
  }, [resumeAt, playerGen])

  // Report progress on a timer while the video plays, and once more on the way
  // out (closing the overlay, switching video, navigating away). The backend
  // ignores anything under a few seconds, so a misclick never lands in history.
  const metaRef = useRef(meta)
  metaRef.current = meta
  useEffect(() => {
    const report = (keepalive = false) => {
      const p = playerRef.current
      if (!p) return
      const m = metaRef.current
      const position = p.getCurrentTime()
      const duration = p.getDuration?.() || m?.duration_seconds || 0
      if (!position) return
      // A broadcast's position is saved like any other, and means the same
      // thing: this far in from the start of the stream, which is a fixed point
      // in it whether you come back an hour later or after it has ended and
      // become a recording. What it must NOT do is mark the video finished —
      // watching live puts the play head at the "end" by definition. So the
      // flag rides along and the backend leaves `watched` alone (see
      // routers/history.py).
      //
      // Resuming needs no special case either: the near-the-end rule already
      // does the right thing here. Paused halfway back, the gap is wide and you
      // return to the pause. Watching at the edge, the position IS the end, so
      // the rule declines to resume — and a live player with no seek opens
      // where it always does, live.
      const live = playerIsLive(p)
      apiFetch('/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // keepalive lets the final report survive the page being torn down.
        keepalive,
        quiet: true,
        body: JSON.stringify({
          youtube_id: videoId,
          position_seconds: position,
          duration_seconds: Math.round(duration),
          live,
          title: m?.title ?? '',
          channel_id: m?.channel_id ?? '',
          channel_name: m?.channel_name ?? '',
          channel_thumbnail: m?.channel_thumbnail ?? '',
          thumbnail_url: m?.thumbnail_url ?? '',
          published_at: m?.published_at ?? '',
          view_count: m?.view_count ?? 0,
          like_count: m?.like_count ?? 0,
          is_short: m?.is_short ?? false,
          score: m?.score ?? 0,
        }),
      }).catch(() => { /* progress is best-effort */ })
    }
    // Whether the ending has been reported, so a player sitting at its end
    // reports it once rather than every tick.
    let endReported = false
    const id = window.setInterval(() => {
      // 1 = PLAYING. Paused or buffering means the position hasn't moved, so
      // there's nothing new to say.
      const state = playerRef.current?.getPlayerState()
      if (state === 1) {
        endReported = false
        report()
      } else if (state === 0 && !endReported) {
        // 0 = ENDED, said once. A broadcast you watched from behind the edge
        // is only seen to be over here (see playerIsLive): every report while
        // it played said `live`, and without this one the first to say
        // otherwise would wait for you to leave the page.
        endReported = true
        report()
      }
    }, HISTORY_REPORT_SEC * 1000)
    const onHide = () => { if (document.visibilityState === 'hidden') report(true) }
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onHide)
      report(true)
    }
  }, [videoId])

  // ── Up next ───────────────────────────────────────────
  // The channel's next video FORWARD IN TIME, offered when this one ends. Asked
  // for on arrival rather than at the end, so the card is already in hand the
  // moment the video finishes instead of appearing a beat afterwards.
  const [nextUp, setNextUp] = useState<VideoItem | null>(null)
  const [ended, setEnded] = useState(false)
  const [nextDismissed, setNextDismissed] = useState(false)
  useEffect(() => {
    setNextUp(null)
    let cancelled = false
    apiFetch(`/api/feed/next/${videoId}${nextFilter ? `?${nextFilter}` : ''}`, { quiet: true })
      .then((r) => r.json())
      // null is the ordinary answer on a channel's newest video — nothing to
      // suggest is a result, not a failure.
      .then((d) => { if (!cancelled && d && d.youtube_id) setNextUp(d) })
      .catch(() => { /* a suggestion is a nicety; losing it costs nothing */ })
    return () => { cancelled = true }
  }, [videoId, nextFilter])

  // 0 = ENDED, 1 = PLAYING. Polled rather than taken from an event, because the
  // embed and a local <video> answer through the same PlayerApi and nothing here
  // needs to know which one it's holding.
  //
  // A running A–B loop is excluded: it reaches the end deliberately, every lap,
  // and being handed the next video each time would be the opposite of what the
  // loop is for.
  const looping = marks.looping
  useEffect(() => {
    const id = window.setInterval(() => {
      const state = playerRef.current?.getPlayerState()
      if (state === 0) { if (!looping) setEnded(true) }
      // Playing again — a replay, or a seek back into the video — takes the card
      // away and re-arms the dismissal for the next ending.
      else if (state === 1) { setEnded(false); setNextDismissed(false) }
    }, END_POLL_MS)
    return () => window.clearInterval(id)
  }, [looping, playerRef])

  useEffect(() => {
    setDescription('')
    setChapters([])
    setHasChat(false)
    let cancelled = false
    apiFetch(`/api/feed/description/${videoId}`)
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return
        setDescription(d?.description || '')
        setChapters(Array.isArray(d?.chapters) ? d.chapters : [])
        setHasChat(d?.chat === true)
      })
      .catch(() => { /* no description box */ })
    return () => { cancelled = true }
  }, [videoId])

  // Scrub-preview frames for the embed, which are also the pictures of its
  // bookmarks, passages and chapters. Only fetched where they can be shown: our
  // own bar, or a video with any of those, while we're streaming rather than
  // playing off disk (a file grabs its own frames, which are better and free).
  // Hovering the card is almost always how you got here and warms the same
  // server-side cache, so this is usually a hit rather than another yt-dlp
  // extraction. An empty object means the video has no storyboards — the popup
  // falls back to the timestamp, a picture to the mark it wears on the bar.
  const [storyboard, setStoryboard] = useState<StoryboardInfo | null>(null)
  const storyboardWanted = EMBED_OWN_CONTROLS || marks.bookmarks.length > 0 || marks.loops.length > 0 || chapters.length > 0
  useEffect(() => {
    setStoryboard(null)
    if (!storyboardWanted || playLocal || !downloadsKnown) return
    let cancelled = false
    apiFetch(`/api/feed/storyboard/${videoId}`, { quiet: true })
      .then((r) => r.json())
      .then((d) => { if (!cancelled && d?.fragment_urls?.length) setStoryboard(d) })
      .catch(() => { /* timestamp-only preview */ })
    return () => { cancelled = true }
  }, [videoId, playLocal, downloadsKnown, storyboardWanted])

  // Prefetch the transcript so `c` toggles instantly. [] = no captions available.
  // Refetches when the chosen language changes; the response's `lang` is the base
  // code actually served (native resolves to a real language), tracked for the menu.
  useEffect(() => {
    setCaptions(null)
    let cancelled = false
    const q = effCaptionLang ? `?lang=${effCaptionLang}` : ''
    apiFetch(`/api/feed/captions/${videoId}${q}`, { quiet: true })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return
        setCaptions(Array.isArray(d?.cues) ? d.cues : [])
        setActiveLang(d?.lang ?? null)
      })
      .catch(() => { if (!cancelled) setCaptions([]) })
    return () => { cancelled = true }
  }, [videoId, effCaptionLang])

  // Once we have started (or adopted) a job, the poll below is the only thing
  // that may touch `gen` — see the probe effect for what it is guarding against.
  const genOwned = useRef(false)
  useEffect(() => {
    genTokenRef.current += 1
    genOwned.current = false
    setGen(null)
    return () => {
      genTokenRef.current += 1
      window.clearInterval(genPoll.current)
    }
  }, [videoId])

  // Follow a job that is already running, rendering cues as they land rather
  // than at the end: at ~8.6x realtime the transcript runs away from the play
  // head almost immediately, so waiting for `done` would mean staring at a
  // blank player for a minute to gain nothing.
  const followJob = useCallback(() => {
    window.clearInterval(genPoll.current)
    genOwned.current = true
    const token = ++genTokenRef.current

    const read = (d: GenState & { cues?: Cue[] }) => {
      if (genTokenRef.current !== token) return
      setGen(d)
      if (d.cues?.length) {
        setCaptions(d.cues)
        setActiveLang(d.lang || null)
      }
      if (d.status !== 'running') {
        window.clearInterval(genPoll.current)
        // Finished: let the menu rebuild itself from the track that now exists,
        // so the generated language takes its place beside any real ones.
        if (d.status === 'done') {
          apiFetch(`/api/feed/caption-langs/${videoId}`, { quiet: true })
            .then((r) => r.json())
            .then((l) => {
              if (genTokenRef.current !== token) return
              setCaptionLangs(Array.isArray(l?.langs) ? l.langs : [])
              setNativeLang(l?.native ?? '')
            })
            .catch(() => { /* the captions still play; only the menu is poorer */ })
        }
      }
    }

    // Two seconds: a window lands every five to ten, so this is responsive
    // without being a request per frame of progress.
    genPoll.current = window.setInterval(() => {
      if (genTokenRef.current !== token) {
        window.clearInterval(genPoll.current)
        return
      }
      apiFetch(`/api/feed/captions-generate/${videoId}`, { quiet: true })
        .then((r) => r.json())
        .then(read)
        .catch(() => { /* transient; the next tick tries again */ })
    }, 2000)
    return { read, token }
  }, [videoId])

  const startGenerating = useCallback(() => {
    setShowCaptions(true)
    setGen((g) => ({ status: 'running', covered: 0, duration: g?.duration ?? 0,
                     lang: '', error: '', supported: true }))
    const { read, token } = followJob()
    apiFetch(`/api/feed/captions-generate/${videoId}`, { method: 'POST', quiet: true })
      .then((r) => r.json())
      .then(read)
      .catch(() => {
        if (genTokenRef.current !== token) return
        setGen((g) => g && { ...g, status: 'error', error: t('Could not start') })
      })
  }, [videoId, followJob])

  // Is there anything to offer here? Only asked when the video turned out to
  // have no track of its own — on everything else this is a request that could
  // only ever answer "nothing to do".
  //
  // The `genOwned` guard is what keeps this cheap check from fighting the job
  // it starts: a running job WRITES captions as its windows land, which would
  // otherwise re-run this effect and reset the very progress it reports.
  useEffect(() => {
    if (genOwned.current) return
    if (captions === null || captions.length || captionLangs.length) return
    let cancelled = false
    apiFetch(`/api/feed/captions-generate/${videoId}`, { quiet: true })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return
        setGen(d)
        // Started from another tab, or before a reload: it is still going, and
        // a progress bar that never moves is worse than none.
        if (d.status === 'running') followJob()
      })
      .catch(() => { /* the offer just doesn't appear */ })
    return () => { cancelled = true }
  }, [videoId, captions, captionLangs.length, followJob])

  // The second (dual-subtitle) track, for a real language the video provides.
  // AI translation doesn't come through here — it streams in blocks below.
  useEffect(() => {
    if (!effCaptionLang2 || effCaptionLang2 === AI_ZH) { setCaptions2(null); setActiveLang2(null); return }
    setCaptions2(null)
    let cancelled = false
    apiFetch(`/api/feed/captions/${videoId}?lang=${effCaptionLang2}`, { quiet: true })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return
        setCaptions2(Array.isArray(d?.cues) ? d.cues : [])
        setActiveLang2(d?.lang ?? null)
      })
      .catch(() => { if (!cancelled) setCaptions2([]) })
    return () => { cancelled = true }
  }, [videoId, effCaptionLang2])

  // Reset the translation buffer whenever the video or the source track changes.
  useEffect(() => {
    aiGenRef.current += 1
    aiAbortRef.current?.abort()
    aiAbortRef.current = null
    setAiSents([])
    aiBusy.current = false
    aiTried.current = new Set()
    aiErrorShown.current = null
    setTranslating(false)
    return () => {
      aiGenRef.current += 1
      aiAbortRef.current?.abort()
      aiAbortRef.current = null
    }
  }, [videoId, effCaptionLang])

  // Translate ahead of the play head, like a video buffering. Runs on the caption
  // tick: walks the contiguous translated span forward from the play head and, if
  // it doesn't reach far enough ahead, asks for the next run of sentences from
  // there. A seek needs no special case — it just lands somewhere uncovered, and
  // the same check fetches that spot next.
  useEffect(() => {
    const aiActive = captionLang === AI_ZH || captionLang2 === AI_ZH
    if (!aiActive || !showCaptions || !captions?.length) return
    if (aiBusy.current) return

    const target = curTime + AI_LOOKAHEAD_SEC
    let at = curTime
    for (;;) {
      const covering = aiSents.find((s) => s.start <= at && at < s.end)
      if (!covering) break
      at = covering.end
      if (at >= target) return  // buffered far enough ahead
    }

    // Some positions can never be covered: past the last sentence (the final
    // AI_LOOKAHEAD_SEC of every video walks off the end), or a gap the model left
    // empty. Without this the walk breaks, we refetch the same spot, the response
    // doesn't extend coverage, and the effect fires again — an endless request
    // loop that flickered the menu between "翻譯中…" and "AI" on a fully
    // translated video. One attempt per position; a failure clears it to retry.
    const spot = Math.round(at)
    if (aiTried.current.has(spot)) return
    aiTried.current.add(spot)

    const gen = aiGenRef.current
    const controller = new AbortController()
    aiAbortRef.current = controller
    aiBusy.current = true
    setTranslating(true)
    apiFetch(
      `/api/feed/captions-translate/${videoId}?lang=${effCaptionLang}&at=${at}&count=${AI_SENTENCES}`,
      { quiet: true, signal: controller.signal }
    )
      .then((r) => r.json())
      .then((d) => {
        if (aiGenRef.current !== gen || controller.signal.aborted) return
        const got = Array.isArray(d?.sentences) ? d.sentences : []
        if (got.length) {
          aiErrorShown.current = null
          setAiSents((prev) => {
            const byStart = new Map(prev.map((s) => [s.start, s]))
            got.forEach((s: { start: number; end: number; text: string }) => byStart.set(s.start, s))
            return [...byStart.values()].sort((a, b) => a.start - b.start)
          })
        } else if (typeof d?.error === 'string' && d.error && aiErrorShown.current !== d.error) {
          aiErrorShown.current = d.error
          pushToast(d.error)
        }
        // `d.lang` is the AI target (zh-Hant). Only record it as the second
        // track's active lang when AI actually IS the second track — otherwise a
        // real second track owns activeLang2.
        if (captionLang2 === AI_ZH) setActiveLang2(d?.lang ?? null)
      })
      .catch(() => {
        if (aiGenRef.current !== gen || controller.signal.aborted) return
        aiTried.current.delete(spot) /* transient — let a later tick retry */
      })
      .finally(() => {
        if (aiGenRef.current !== gen) return
        if (aiAbortRef.current === controller) aiAbortRef.current = null
        aiBusy.current = false
        setTranslating(false)
      })
  }, [captionLang, captionLang2, showCaptions, captions, curTime, aiSents, videoId, effCaptionLang])

  // Persist how captions look so it carries to the next video and next session.
  // The languages aren't kept here (see CAPTION_PREFS_KEY); nor is the AI
  // translation — restoring it would fire a translation (real tokens, real
  // latency) on every video you open. The one place it comes back is a channel
  // you left it on, with the caption_memory setting asking for that (below).
  useEffect(() => {
    savePref(CAPTION_PREFS_KEY, JSON.stringify({
      on: showCaptions,
      mode: captionMode,
      pos: captionPos,
      pos2: captionPos2,
      size: captionSize,
    }))
  }, [showCaptions, captionMode, captionPos, captionPos2, captionSize])

  // Captions remembered for this video's channel (lib/channelCaptions), applied
  // once the channel is known: at once from a card, a moment later on a cold
  // load. Only a change made here is saved — the first run per channel applies
  // and returns, so merely opening a video doesn't set its channel.
  const capChannelId = meta?.channel_id ?? ''
  const capChannel = useRef('')
  useEffect(() => {
    if (!capChannelId) return
    if (capChannel.current !== capChannelId) {
      capChannel.current = capChannelId
      const saved = loadChannelCaptions(capChannelId)
      if (saved) {
        setShowCaptions(saved.on)
        if (saved.lang !== undefined) {
          setCaptionLang(saved.lang)
          setCaptionLang2(saved.lang2 ?? '')
        }
      }
      return
    }
    saveChannelCaptions(capChannelId, { on: showCaptions, lang: captionLang, lang2: captionLang2 })
  }, [capChannelId, showCaptions, captionLang, captionLang2])

  // Which of English/Chinese/Japanese/Korean this video offers (native, uploaded,
  // or auto-translated) — populates the caption language switcher.
  useEffect(() => {
    let cancelled = false
    apiFetch(`/api/feed/caption-langs/${videoId}`, { quiet: true })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return
        setCaptionLangs(Array.isArray(d?.langs) ? d.langs : [])
        setNativeLang(typeof d?.native === 'string' ? d.native : '')
      })
      .catch(() => { if (!cancelled) { setCaptionLangs([]); setNativeLang('') } })
    return () => { cancelled = true }
  }, [videoId])

  // Same guard as the caption languages: only honour a pick this video offers.
  // AI_ZH is exempt — it's a translation of the source track, not a track the
  // video provides, so it appears in no video's language list.
  const transcriptIsAI = transcriptLang === AI_ZH
  const pickedTranscriptLang = transcriptIsAI || offersLang(transcriptLang) ? transcriptLang : ''

  // The transcript's track, when it differs from the one already fetched for the
  // captions. Null means "use the caption cues" — no second request for the
  // common case where both are the same language.
  useEffect(() => {
    const same = !pickedTranscriptLang || pickedTranscriptLang === (activeLang || effCaptionLang)
    if (!transcriptWanted || same || transcriptIsAI) { setTranscriptCues(null); return }
    let cancelled = false
    apiFetch(`/api/feed/captions/${videoId}?lang=${pickedTranscriptLang}`, { quiet: true })
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setTranscriptCues(Array.isArray(d?.cues) ? d.cues : []) })
      .catch(() => { if (!cancelled) setTranscriptCues([]) })
    return () => { cancelled = true }
  }, [videoId, transcriptWanted, pickedTranscriptLang, activeLang, effCaptionLang, transcriptIsAI])

  // The AI transcript translates the WHOLE video, unlike the caption version that
  // only stays ahead of the play head: a transcript is for reading and searching
  // end to end, so a half-translated one is barely useful. It still arrives in
  // batches, rendered as they land, walking forward from the last covered end
  // until a short response says we've run out of video.
  useEffect(() => {
    if (!transcriptWanted || !transcriptIsAI || !captions?.length) return
    let cancelled = false
    // Resume from the end of what's already here rather than restarting at 0:
    // closing and reopening the panel would otherwise replay the whole walk as
    // cache hits — harmless but a burst of pointless requests.
    let resumeAt = 0
    for (;;) {
      const covering = aiTranscriptRef.current.find((s) => s.start <= resumeAt && resumeAt < s.end)
      if (!covering) break
      resumeAt = covering.end
    }
    if (aiTranscriptDone.current) return
    setAiTranscriptBusy(true)
    ;(async () => {
      let at = resumeAt
      for (let batch = 0; batch < AI_TRANSCRIPT_MAX_BATCHES; batch++) {
        if (cancelled) return
        try {
          const r = await apiFetch(
            `/api/feed/captions-translate/${videoId}?lang=${effCaptionLang}&at=${at}&count=${AI_SENTENCES}`,
            { quiet: true }
          )
          const d = await r.json()
          const got: { start: number; end: number; text: string }[] = Array.isArray(d?.sentences) ? d.sentences : []
          if (cancelled) return
          if (!got.length) {
            if (typeof d?.error === 'string' && d.error && aiErrorShown.current !== d.error) {
              aiErrorShown.current = d.error
              pushToast(d.error)
            }
            break
          }
          aiErrorShown.current = null
          setAiTranscript((prev) => {
            const byStart = new Map(prev.map((s) => [s.start, s]))
            got.forEach((s) => byStart.set(s.start, s))
            return [...byStart.values()].sort((a, b) => a.start - b.start)
          })
          const end = got[got.length - 1].end
          if (got.length < AI_SENTENCES || !(end > at)) {  // ran out of video
            if (!cancelled) aiTranscriptDone.current = true
            break
          }
          at = end
        } catch {
          break  // leave what we have; reopening the panel retries
        }
      }
      if (!cancelled) setAiTranscriptBusy(false)
    })()
    return () => { cancelled = true; setAiTranscriptBusy(false) }
  }, [videoId, transcriptWanted, transcriptIsAI, captions, effCaptionLang])

  // A new video or a different source track invalidates the translation.
  useEffect(() => { setAiTranscript([]); aiTranscriptDone.current = false }, [videoId, effCaptionLang])

  // Close the transcript's language menu on an outside click.
  useEffect(() => {
    if (!showTranscriptLangMenu) return
    const onDown = (e: MouseEvent) => {
      if (transcriptLangRef.current && !transcriptLangRef.current.contains(e.target as Node)) setShowTranscriptLangMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showTranscriptLangMenu])

  useEffect(() => {
    if (!showPanelTranscriptLangMenu) return
    const onDown = (e: MouseEvent) => {
      if (panelTranscriptLangRef.current && !panelTranscriptLangRef.current.contains(e.target as Node)) {
        setShowPanelTranscriptLangMenu(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showPanelTranscriptLangMenu])

  useEffect(() => {
    if (!panelOpen || panelTabShown !== 'transcript') setShowPanelTranscriptLangMenu(false)
  }, [panelOpen, panelTabShown])

  // Close the caption menu on an outside click (mirrors the save popover).
  useEffect(() => {
    if (!showCaptionMenu) return
    const onDown = (e: MouseEvent) => {
      if (captionMenuRef.current && !captionMenuRef.current.contains(e.target as Node)) setShowCaptionMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showCaptionMenu])

  // While captions are on, sample the play position to drive the word reveal. The
  // open transcript needs the same tick to follow along, at a lazier rate — its
  // highlight moves once a sentence, so 120ms would be ~8 renders per useful change.
  useEffect(() => {
    if (!showCaptions && !timeWanted) return
    const id = window.setInterval(() => {
      const p = playerRef.current
      if (p) setCurTime(p.getCurrentTime())
    }, showCaptions ? 120 : 500)
    return () => window.clearInterval(id)
  }, [showCaptions, timeWanted])
  // The chapter button's own tick: the playing chapter, set only when it
  // changes, so the page isn't redrawn twice a second for a label that moves
  // a few times a video.
  const [barChapter, setBarChapter] = useState(-1)
  const readBarChapter = () => {
    const p = playerRef.current
    if (p) setBarChapter(chapters.indexOf(chapterAt(chapters, p.getCurrentTime()) as Chapter))
  }
  useEffect(() => {
    if (!ownBar || !chapters.length) return
    readBarChapter()
    const id = window.setInterval(readBarChapter, 500)
    return () => window.clearInterval(id)
  }, [ownBar, chapters])  // eslint-disable-line react-hooks/exhaustive-deps

  // The AI-translated sentences as whole-line cues. Shared by whichever slot picked
  // AI (main or second): each translated sentence already covers its own span, and
  // partially buffered stretches simply render as far as they've got. A long one
  // is shown a piece at a time, as a long word-timed sentence is (see splitTimed).
  // Each leaves with its source line, not in the silence before the next one.
  const aiCues = useMemo<Cue[]>(
    () => aiSents.map((s) => ({ start: s.start, end: s.until ?? s.end, text: s.text })).flatMap(splitTimed).map((s) => ({
      start: s.start, dur: s.end - s.start, text: s.text,
      words: [{ t: s.start, text: s.text }],
    })),
    [aiSents]
  )
  // The second (dual-subtitle) track's cues: a real fetched track, or the AI cues.
  const secondCues = useMemo(
    () => (captionLang2 === AI_ZH ? aiCues : captions2),
    [captionLang2, aiCues, captions2]
  )

  // Sentence groupings for "Whole sentence" mode (independent of curTime, so memoize
  // per cue list rather than recomputing every poll tick).
  const sentences = useMemo(() => toSentences(captions), [captions])
  const sentences2 = useMemo(() => toSentences(secondCues), [secondCues])

  // An open transcript on a wide screen turns the details pane into a fixed-height
  // two-column layout. Only while pinned: unpinned, the page itself scrolls and
  // there's no pane height to fill.
  const twoCol = !isDesktopViewport && sidePanel !== null && !!captions?.length
  const effectivePinned = !isDesktopViewport && pinned
  const fillsPane = effectivePinned && twoCol

  // Word-segment tracks (auto captions) reveal word-by-word and split sentences
  // mid-clause across cues, so stitching them into whole sentences reads far
  // better as prose. Whole-cue tracks (manual/translated subs) are already
  // author-written lines — stitching only glues together lines that happen not to
  // end in punctuation — so those render one row per cue, like the caption block.
  // AI rows arrive pre-split into sentences (the backend does its own pass).
  const transcript = useMemo(() => {
    if (transcriptIsAI) return aiTranscript
    const src = transcriptCues ?? captions
    if (!src?.length) return []
    if (src.some((c) => c.words && c.words.length > 1)) return toSentences(src, false)
    return src
      .map((c, i) => ({ start: c.start, end: i + 1 < src.length ? src[i + 1].start : Number.POSITIVE_INFINITY, text: c.text.trim() }))
      .filter((s) => s.text)
  }, [transcriptIsAI, aiTranscript, transcriptCues, captions])
  // The panel's other two lists of moments. A chapter row is its title; a
  // bookmark row is its note, or else what's being said there, or else which
  // chapter it's in — a bare timestamp says nothing about why you marked it.
  // A passage's row is the same, for its start. What you wrote reads brighter
  // than what was found for you (markLine).
  // Each lights the last row the play head has passed, as the transcript does.
  // Off a file, each picture is grabbed from the file itself — only once the
  // list it's in is showing, and then kept. A passage's picture is its start.
  const momentFrame = useFileFrames(playLocal ? localSrc : null, [
    ...(showBookmarkMenu || (panelShows('bookmarks') && activeMarksSubTab === 'bookmarks') ? marks.bookmarks.map((b) => b.position_seconds) : []),
    ...(showLoopMenu || (panelShows('bookmarks') && activeMarksSubTab === 'loops') ? marks.loops.map((l) => l.a ?? 0) : []),
    ...(showChapterMenu || (panelShows('bookmarks') && activeMarksSubTab === 'chapters') ? chapters.map((c) => c.start) : []),
  ])
  const chapterRows = useMemo(
    () => chapters.map((c) => ({ start: c.start, text: c.title, frame: momentFrame(c.start) })),
    [chapters, momentFrame],
  )
  const activeChapter = chapters.indexOf(chapterAt(chapters, curTime) as Chapter)
  const foundAt = useCallback((at: number) => (
    transcript.find((s) => s.start <= at && at < s.end)?.text || chapterAt(chapters, at)?.title || ''
  ), [transcript, chapters])
  const bookmarkRows = useMemo(() => marks.bookmarks.map((b) => {
    const at = b.position_seconds
    return { id: b.id, start: at, note: b.note, frame: momentFrame(at), text: b.note || foundAt(at) }
  }), [marks.bookmarks, foundAt, momentFrame])
  const duration = meta?.duration_seconds ?? 0
  const loopRows = useMemo(() => marks.loops.map((l) => {
    const at = l.a ?? 0
    return {
      id: l.id, start: at, when: loopLabel(l), note: l.note, frame: momentFrame(at),
      found: foundAt(at), text: l.note || foundAt(at),
      looping: loopActive(l, duration),
      // As the menu's row does: the running one stops, any other starts.
      title: l.active ? t('Stop repeating ({key})', { key: shortcutLabel('loopClear') }) : t('Repeat this passage'),
    }
  }), [marks.loops, foundAt, momentFrame, duration])
  const activeLoop = marks.loops.findIndex((l) => l.active)
  const activeBookmark = marks.bookmarks.reduce((last, b, i) => (b.position_seconds <= curTime + 0.05 ? i : last), -1)
  const activeRow = useMemo(() => {
    if (!transcriptWanted) return -1
    let i = -1
    while (i + 1 < transcript.length && transcript[i + 1].start <= curTime + 0.05) i++
    return i
  }, [transcriptWanted, transcript, curTime])

  // Centre the active row in the transcript's own box — scrollIntoView would drag
  // the whole details column along with it. Measured from the rects rather than
  // offsetTop: the row's offsetParent is an ancestor of the box, so its offsetTop
  // is in the wrong coordinate space and lands the row off-centre.
  // The jump is instant, not smooth: a smooth scroll emits scroll events the whole
  // way, and for most of that trip the active row is still off-screen, so
  // onTranscriptScroll would read it as the reader scrolling away and cancel the
  // very scroll that's running. Instant lands in one event with the row already
  // centred, and the hops are one sentence long anyway.
  //
  // As a tab (see panelsAsTabs) the transcript has no box of its own: it runs
  // its full length in the details column, and what scrolls it is whatever
  // scrolls the column — so "the box" is the nearest ancestor that scrolls.
  const transcriptFlows = tabbedPanel === 'transcript'
  const transcriptScroller = (): HTMLElement | null => {
    if (!transcriptFlows) return transcriptRef.current
    let el = transcriptRef.current?.parentElement ?? null
    while (el && !(/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight)) el = el.parentElement
    return el
  }
  const centerActiveRow = () => {
    const row = activeRowRef.current
    const box = transcriptScroller()
    if (!row || !box) return
    const delta = row.getBoundingClientRect().top - box.getBoundingClientRect().top
    box.scrollTo({ top: box.scrollTop + delta - (box.clientHeight - row.clientHeight) / 2 })
  }

  // The rows on screen, each carrying its index in the full transcript so the
  // active-row highlight survives filtering. A search narrows the list rather than
  // just marking hits: the point is to find a moment, then click into it.
  // The track the transcript is actually showing, and its label for the button.
  const transcriptTrackLang = pickedTranscriptLang || activeLang || effCaptionLang
  const transcriptLangLabel = transcriptIsAI
    ? t('Chinese')
    : captionLangs.find((l) => l.code === transcriptTrackLang)?.label ?? t('Language')

  const searching = transcriptQuery.trim().length > 0
  // Off the play head in a flowing transcript: the column offers the way back.
  const syncOffered = transcriptFlows && !following && !searching
  const visibleRows = useMemo(() => {
    const q = transcriptQuery.trim().toLowerCase()
    const rows = transcript.map((s, i) => ({ s, i }))
    return q ? rows.filter(({ s }) => s.text.toLowerCase().includes(q)) : rows
  }, [transcript, transcriptQuery])
  const panelTranscriptRows = useMemo(
    () => (searching ? visibleRows.map(({ s }) => s) : transcript),
    [searching, visibleRows, transcript],
  )
  const panelActiveTranscriptRow = searching
    ? visibleRows.findIndex(({ i }) => i === activeRow)
    : activeRow

  // Follow the play head, unless the reader has scrolled away (see
  // onTranscriptScroll) or is searching — a filtered list is theirs to read.
  useEffect(() => {
    if (following && !searching) centerActiveRow()
  }, [activeRow, showTranscript, following, searching])

  // Reading somewhere else stops the auto-scroll fighting the reader. "Somewhere
  // else" = the active row scrolled out of the box; our own centering leaves it
  // centred, so this needs no flag to tell programmatic scrolls from real ones.
  const onTranscriptScroll = () => {
    const row = activeRowRef.current
    const box = transcriptScroller()
    if (!row || !box) return
    const r = row.getBoundingClientRect()
    const b = box.getBoundingClientRect()
    setFollowing(r.bottom > b.top && r.top < b.bottom)
  }

  // Flowing, the scroll to watch is the column's, which doesn't bubble up to
  // the list — so catch it on the way down, as the back-to-top button does.
  useEffect(() => {
    if (!transcriptFlows) return
    const onScroll = (e: Event) => { if (e.target === transcriptScroller()) onTranscriptScroll() }
    document.addEventListener('scroll', onScroll, true)
    return () => document.removeEventListener('scroll', onScroll, true)
  }, [transcriptFlows])

  // A new video (or reopening the panel) starts back in sync, with a clean search.
  useEffect(() => { setFollowing(true); setTranscriptQuery('') }, [videoId, showTranscript])

  // A different track is a different set of rows — re-centre on the play head.
  useEffect(() => { setFollowing(true) }, [transcriptLang])

  // "Whole sentence" ONLY transforms word-segment tracks — auto captions that reveal
  // word-by-word (some cue carries per-word timing). It stitches their rolling
  // fragments back into whole sentences. Whole-cue tracks (manual/translated subs,
  // and word-less ASR) are already whole lines authored by the source, so the mode
  // is a no-op for them: we render their cues as-is in both modes.
  const captionLines = useMemo(
    () => {
      if (!showCaptions) return []
      // AI as the main track: render the translated sentences directly (whole
      // lines, no word-by-word mode). The source track is still fetched into
      // `captions` — it feeds the translation — but isn't shown here.
      if (captionLang === AI_ZH) return linesAt(aiCues, curTime)
      const wordSegment = !!captions?.some((c) => c.words && c.words.length > 1)
      return captionMode === 'sentence' && wordSegment ? sentenceLinesAt(sentences, curTime) : linesAt(captions, curTime)
    },
    [showCaptions, captionLang, aiCues, captionMode, sentences, captions, curTime]
  )
  const captionLines2 = useMemo(
    () => {
      if (!showCaptions || !captionLang2) return []
      // A persisted second language can coincide with the main once the main
      // resolves (e.g. native → zh, saved second also zh) — don't show it twice.
      // Only when the main slot actually SHOWS that track, though: with AI as the
      // main, `activeLang` is its English source but the display is Chinese, so an
      // English second is not a duplicate of anything on screen.
      if (captionLang !== AI_ZH && activeLang2 && activeLang2 === activeLang) return []
      const wordSegment = !!secondCues?.some((c) => c.words && c.words.length > 1)
      return captionMode === 'sentence' && wordSegment ? sentenceLinesAt(sentences2, curTime) : linesAt(secondCues, curTime)
    },
    [showCaptions, captionLang, captionLang2, sentences2, secondCues, curTime, captionMode, activeLang, activeLang2]
  )

  // AI translation into Traditional Chinese — offered only once we know the source
  // track's language and it isn't already Chinese. `nativeLang` stands in until the
  // track itself resolves, so the row appears with the rest of the menu rather than
  // a round-trip later.
  const aiSourceLang = activeLang || (effCaptionLang || nativeLang)
  const aiTranslateAvailable = !!aiSourceLang && aiSourceLang !== 'zh'

  // The caption menu is two mirrored columns — Main and Second — each listing every
  // track the video offers plus (when available) the AI translation. There's no
  // "Off" row: an empty slot IS off. `curMain`/`curSecond` are the resolved codes
  // each slot currently shows, so the menu can tick the right rows — the main slot's
  // '' native default resolves through activeLang/nativeLang.
  const curMain = showCaptions ? (captionLang || activeLang || nativeLang || '') : ''
  // A restored second pick can coincide with the main once the main resolves (e.g.
  // native → en, saved second also en). The overlay already dedupes it; treat it as
  // off here too so the menu doesn't tick the same track in both columns.
  // Captions off means both slots read empty, as the main already does: a second
  // ticked while nothing shows would come back with the next main picked, and the
  // main it replaced would have nowhere to go.
  const curSecond = captionLang2 && curMain && captionLang2 !== curMain ? captionLang2 : ''
  // Commit a (main, second) pair. Invariant: no second without a main — an empty
  // main with a second set promotes the second up. Slots can't hold the same track.
  const setSlots = (main: string, second: string) => {
    if (!main && second) { main = second; second = '' }
    setShowCaptions(!!main)
    if (main) setCaptionLang(main)
    setCaptionLang2(second)
  }
  // What a click on each column does is lib/captionSlots — a replaced main drops
  // into an empty Second, among the rest.
  const pickMain = (code: string) => setSlots(...pickMainSlots(code, curMain, curSecond))
  const pickSecond = (code: string) => setSlots(...pickSecondSlots(code, curMain, curSecond))
  // A word-segment track shows two rows — whole sentences vs word-by-word — instead
  // of a nested toggle. Picking a variant switches to that display mode and selects
  // the track in the given slot (if it isn't already there); re-picking the active
  // variant toggles the slot off, like any other active row. captionMode is global
  // — it drives both slots' rendering — so the variant rows appear in whichever
  // column holds a word-segment track.
  const pickMode = (
    pick: (code: string) => void,
    cur: string,
    code: string,
    mode: 'word' | 'sentence',
  ) => {
    if (code === cur && captionMode === mode) { pick(code); return }
    setCaptionMode(mode)
    if (code !== cur) pick(code)
  }

  // One tenth per press, clamped at both ends (roundSize does the clamping, and
  // keeps the value printable — see the note on it).
  const stepCaptionSize = (delta: number) =>
    setCaptionSize((cur) => roundSize(cur + delta * CAPTION_SIZE_STEP))
  const captionDisplayIsDefault =
    captionPos === CAPTION_DISPLAY_DEFAULTS.pos && captionPos2 === CAPTION_DISPLAY_DEFAULTS.pos2 &&
    captionSize === CAPTION_DISPLAY_DEFAULTS.size

  // Whether the currently-loaded main / second tracks carry per-word timing. Only a
  // word-segment track (auto captions) supports the word-by-word reveal; a whole-cue
  // track (manual/translated subs) is already whole lines, so the mode is a no-op.
  const mainIsWordSegment = !!captions?.some((c) => c.words && c.words.length > 1)
  const secondIsWordSegment = !!captions2?.some((c) => c.words && c.words.length > 1)
  // Remember which languages are word-segment as we load them, so the "word-by-word"
  // variant shows for that language in both columns regardless of what's selected.
  useEffect(() => {
    setWordSegLangs((prev) => {
      const next = new Set(prev)
      if (mainIsWordSegment && activeLang) next.add(activeLang)
      if (secondIsWordSegment && activeLang2) next.add(activeLang2)
      return next.size === prev.size ? prev : next
    })
  }, [mainIsWordSegment, secondIsWordSegment, activeLang, activeLang2])
  useEffect(() => { setWordSegLangs(new Set()) }, [videoId])

  // Create the full-size player, with sound whenever the browser will allow it:
  // after a click on the page, but also on a reload, or a page opened from
  // YouTube when the site is set to "Sound: Allow" (see maySoundAutoplay). When
  // it won't, the player starts MUTED, since a blocked unmuted autoplay doesn't
  // error, it wedges on a buffering spinner. The answer can still be wrong
  // (Chrome deciding the origin lacks media engagement), so a watchdog checks
  // whether playback actually started; if not, it recreates the player MUTED,
  // which always plays (unmute via the embed's speaker — that click is a real
  // gesture inside the iframe, so the audio loads properly).
  useEffect(() => {
    // Wait for the source decision, then build the embed only if it won. A
    // downloaded copy or direct-stream fallback is played by the <video> below
    // instead — no embed at all, so nothing here applies.
    if (!sourceChosen || useNativeVideo) return
    let player: { destroy: () => void } | null = null
    let cancelled = false
    let watchdog: number | undefined
    let youtubeCaptionsHidden = false
    // A tab opened behind the one you're in builds its player when you come
    // to it, and starts playing then (lib/tabShown).
    Promise.all([ensureYTApi(), forcedMuted ? false : maySoundAutoplay(), whenTabShown()]).then(([, sound]) => {
      if (cancelled || !hostRef.current) return
      const startMuted = !sound
      // YT.Player replaces the node it's given with an iframe, so hand it a fresh
      // child that React never reconciles (mirrors the VideoCard preview pattern).
      const el = document.createElement('div')
      el.style.width = '100%'
      el.style.height = '100%'
      hostRef.current.innerHTML = ''
      hostRef.current.appendChild(el)
      player = new window.YT.Player(el, {
        videoId,
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay: 1, mute: startMuted ? 1 : 0, controls: EMBED_OWN_CONTROLS ? 0 : 1,
          rel: 0, modestbranding: 1, playsinline: 1, fs: 1,
        },
        events: {
          onReady: (e) => {
            playerRef.current = e.target
            setPlayerGen((n) => n + 1)
            e.target.setVolume(volumeRef.current)
            // Focus the player box (not the iframe) so OUR shortcut handler
            // owns the keyboard from the start — including ArrowUp/Down for
            // volume, which the embedded iframe doesn't handle, and f/m, which
            // otherwise only work while the iframe holds focus.
            playerBoxRef.current?.focus()
            // Stall watchdog for the unmuted attempt: if we're not actually
            // PLAYING within 4s of ready, the autoplay was blocked → rebuild
            // muted rather than spinning forever.
            if (!startMuted) {
              const readyAt = Date.now()
              watchdog = window.setInterval(() => {
                const p = playerRef.current
                if (!p) return
                if (p.getPlayerState() === 1) { window.clearInterval(watchdog); return }
                if (Date.now() - readyAt > 4000) {
                  window.clearInterval(watchdog)
                  if (!cancelled) setForcedMuted(true)
                }
              }, 250)
            }
          },
          // Ours are the captions. Over YouTube's own bar it gets one go, so
          // its CC button can still bring its captions back.
          onApiChange: (e) => {
            if ((EMBED_OWN_CONTROLS || !youtubeCaptionsHidden) && hideYouTubeCaptions(e.target)) youtubeCaptionsHidden = true
          },
          // 101 / 150 = embedding disabled by the uploader — try direct-stream fallback first.
          onError: () => {
            if (!cancelled) setStreamFallback((cur) => (cur === 'idle' ? 'loading' : cur))
          },
        },
      })
    })
    return () => {
      cancelled = true
      if (watchdog) window.clearInterval(watchdog)
      playerRef.current = null
      try { player?.destroy() } catch { /* already gone */ }
      if (hostRef.current) hostRef.current.innerHTML = ''
    }
  }, [videoId, forcedMuted, useNativeVideo, sourceChosen])

  // Publish the local <video> (or direct stream <video> + <audio>) as the player
  // once its metadata is in. Waiting for that matters: publishing it is what
  // releases the resume seek, and a currentTime set before the duration is known
  // is silently dropped. Autoplay follows the same rule as the embed — try with
  // sound, fall back to muted when the browser refuses.
  const onLocalReady = () => {
    const el = videoRef.current
    if (!el) return
    const aud = streamAudioSrc ? audioRef.current : null
    const api = localPlayer(el, aud)
    playerRef.current = api
    setPlayerGen((n) => n + 1)
    const soundEl = aud ?? el
    if (aud) {
      el.muted = true
      aud.muted = false
    }
    soundEl.volume = Math.max(0, Math.min(1, volumeRef.current / 100))
    playerBoxRef.current?.focus()

    const pending = pendingSwitchRef.current
    if (pending) {
      pendingSwitchRef.current = null
      el.currentTime = pending.time
      el.playbackRate = pending.rate
      if (aud) {
        aud.currentTime = pending.time
        aud.playbackRate = pending.rate
      }
      if (pending.wasPlaying) api.playVideo()
      return
    }

    if (!tabShown) return

    if (aud) {
      streamStartupDoneRef.current = true
      streamWantsPlayRef.current = true
      // Wait until both video and audio have readyState >= 2 (the sync effect's
      // canplay handlers start both in lockstep so audio never runs over a black frame).
      if (el.readyState >= 2 && aud.readyState >= 2) {
        aud.currentTime = el.currentTime
        aud.playbackRate = el.playbackRate
        void el.play().catch(() => {})
        void aud.play().catch((err: unknown) => {
          if ((err as { name?: string })?.name === 'NotAllowedError') {
            aud.muted = true
            void aud.play().catch(() => {})
          }
        })
      }
    } else {
      el.play().catch((err: unknown) => {
        if ((err as { name?: string })?.name === 'NotAllowedError') {
          el.muted = true
          el.play().catch(() => { /* leave it paused; the controls still work */ })
        }
      })
    }
  }

  const onStreamAudioReady = () => {
    const aud = audioRef.current
    const vid = videoRef.current
    if (!aud || !vid) return
    const pending = pendingAudioSwitchRef.current
    if (pending) {
      pendingAudioSwitchRef.current = null
      aud.muted = pending.muted
      aud.volume = Math.max(0, Math.min(1, volumeRef.current / 100))
      aud.currentTime = vid.currentTime
      aud.playbackRate = vid.playbackRate
      if (pending.wasPlaying || !vid.paused) {
        void aud.play().catch((err: unknown) => {
          if ((err as { name?: string })?.name === 'NotAllowedError') {
            aud.muted = true
            void aud.play().catch(() => {})
          }
        })
      }
      return
    }
    aud.muted = false
    aud.volume = Math.max(0, Math.min(1, volumeRef.current / 100))
    // Only start once video ALSO has frames ready (vid.readyState >= 2).
    if (tabShown && streamWantsPlayRef.current && vid.readyState >= 2 && aud.readyState >= 2) {
      if (Math.abs(aud.currentTime - vid.currentTime) > 0.15) aud.currentTime = vid.currentTime
      aud.playbackRate = vid.playbackRate
      if (vid.paused) void vid.play().catch(() => {})
      if (aud.paused) {
        void aud.play().catch((err: unknown) => {
          if ((err as { name?: string })?.name === 'NotAllowedError') {
            aud.muted = true
            void aud.play().catch(() => {})
          }
        })
      }
    }
  }
  useEffect(() => () => { playerRef.current = null }, [videoId])

  // Store → player: apply shared-volume changes to a live player.
  useEffect(() => { playerRef.current?.setVolume(volume) }, [volume])

  // Player → store: if you change volume with the embed's own control, push it
  // back so previews follow. (No update while muted — that shouldn't zero it.)
  // The store snaps to VOLUME_STEP, so the embed's own 48 becomes our 50 and is
  // written straight back to it — otherwise the two would sit two points apart
  // with nothing to reconcile them (a no-op set fires no store update).
  // The same tick answers "is it playing?", which is what tells our overlays
  // over the embed when to fade (see chromeUp) — the embed fires no events
  // we can listen to, and one poll serves both.
  useEffect(() => {
    const id = setInterval(() => {
      const p = playerRef.current
      if (!p) return
      // BUFFERING (3) counts as running: a stall shouldn't raise the chrome and
      // then drop it again every time the network hiccups.
      const s = p.getPlayerState()
      setPlaying(s === 1 || s === 3)
      if (p.isMuted()) return
      const v = Math.round(p.getVolume())
      if (v < 0 || v === volumeRef.current) return
      const snapped = Math.round(v / VOLUME_STEP) * VOLUME_STEP
      if (snapped !== v) p.setVolume(snapped)
      setAudioVolume(snapped)
    }, 1000)
    return () => clearInterval(id)
  }, [])

  // Player keyboard shortcuts, handled at the window level so they work wherever
  // focus is on the page (the details below, the action pills, empty space) —
  // not only while the cross-origin iframe holds focus. We drive the player
  // through the IFrame API and preventDefault so keys don't scroll the page.
  //
  // ArrowUp/Down (volume) is implemented here on purpose: YouTube's *embedded*
  // iframe doesn't bind them to volume the way youtube.com does, so focusing the
  // video can't help — we adjust the shared volume ourselves. (Any of these can
  // only fire while focus isn't trapped inside the iframe, since a cross-origin
  // iframe swallows its own key events; that's why we focus the container above.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement
        || (t instanceof HTMLElement && t.isContentEditable)) return
      // A shortcut is a BARE key. Chords belong to the browser and the OS:
      // ⌘C/⌘F/⌘L, and on a Mac ⌘[ / ⌘] are back and forward — all of which we
      // would otherwise swallow, since we match on `key` alone. Copying text out
      // of the page was the one people hit.
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Escape' && instantFullRef.current) {
        e.preventDefault()
        setInstantFullscreen(false)
        return
      }
      const p = playerRef.current
      if (!p) return
      // Any shortcut counts as being here — in fullscreen it's the only activity
      // we can see at all (see chromeAwake). Safe from this once-bound listener:
      // it only writes a ref and sets state. Set here rather than left to the
      // timer, so a volume key brings up the bar without a flash of the hint.
      //
      // Not in focus mode, where the whole point is that steering by keyboard
      // doesn't paint the bar back over the picture. The volume HUD, which
      // answers a keypress directly, is separate and still shows; it's the bar
      // that stays down.
      if (!focusModeRef.current) { wakeChrome(); setChromeIdle(false) }
      // What the key means, not which key it is: the binding is a setting
      // (lib/shortcuts.ts), so this handler asks the table rather than
      // comparing letters. `space` is the one key not in it — every player
      // plays and pauses on it whatever `playPause` is bound to.
      const action = e.code === 'Space' ? 'playPause' : actionFor(e.key)
      if (!action) return
      if (action === 'playPause') {
        e.preventDefault()
        if (p.getPlayerState() === 1) p.pauseVideo(); else p.playVideo()
      } else if (action === 'mute') {
        e.preventDefault()
        const willMute = !p.isMuted()
        if (willMute) p.mute(); else p.unMute()
        showVolHint(volumeRef.current, willMute)
      } else if (action === 'fullscreen') {
        e.preventDefault()
        // Fullscreen OUR box, not the iframe. A fullscreen cross-origin iframe
        // traps keyboard focus (our shortcuts die, YouTube's native ones take
        // over) and still doesn't give a clean pause — so the box wins: our
        // overlays and shortcuts keep working, at the cost of YouTube's inline
        // pause UI showing the control bar. (Safe to call the render-scope
        // closure from this once-bound listener: it only reads refs.)
        toggleFullscreen()
      } else if (action === 'volumeUp' || action === 'volumeDown') {
        e.preventDefault()
        const up = action === 'volumeUp'
        const next = Math.max(0, Math.min(100, Math.round(volumeRef.current + (up ? 5 : -5))))
        if (up && p.isMuted()) p.unMute()  // raising volume unmutes, like YouTube
        volumeRef.current = next  // update now so key-repeat bursts accumulate (ref lags a render)
        setAudioVolume(next)  // shared store → applies to the player and previews
        showVolHint(next, !up && p.isMuted())
      } else if (action === 'captions') {
        // Toggle OUR caption overlay (rendered from the transcript). YouTube's
        // native `c` only works while the iframe is focused, which we avoid.
        e.preventDefault()
        setShowCaptions((v) => !v)
      } else if (action === 'videoPanel') {
        // The same toggle as the button beside CC. Opening it is the ask that
        // fetches whatever its tab shows, the same as pressing the button.
        e.preventDefault()
        setPanelOnVideo((v) => !v)
      } else if (action === 'danmaku') {
        // The same toggle as its buttons, which only a stream with a chat
        // replay has: elsewhere it would change a setting nothing shows.
        if (!hasChatRef.current) return
        e.preventDefault()
        setDanmaku((d) => ({ ...d, on: !d.on }))
      } else if (action === 'pin') {
        if (matchMedia('(min-width: 768px)').matches) return
        // The same toggle the pin button makes: whether the player holds its
        // place while the details scroll, or the whole page scrolls together.
        // Deciding that is a thing you do WHILE reading the comments, which is
        // exactly when the mouse is nowhere near the player — so it earns a key.
        e.preventDefault()
        setPinned((v) => !v)
      } else if (action === 'speedUp' || action === 'speedDown') {
        // One step along the speeds you chose (the `playback_speeds` setting),
        // set on the player directly — the bar's label reads the rate back off
        // it, so it shows the new speed without this knowing the bar exists.
        e.preventDefault()
        p.setPlaybackRate?.(nextSpeed(p.getPlaybackRate?.() ?? 1, action === 'speedUp' ? 1 : -1))
      } else if (action === 'back10' || action === 'forward10') {
        e.preventDefault()
        p.seekTo(Math.max(0, p.getCurrentTime() + (action === 'back10' ? -10 : 10)), true)
      } else if (action === 'speedToggle' || action === 'speedStepDown' || action === 'speedStepUp') {
        // The speed keys (lib/speedKeys.ts): A between normal speed and yours,
        // S/D a step. A key held down doesn't repeat them.
        e.preventDefault()
        if (e.repeat) return
        const range = playLocalRef.current ? FILE_RANGE : EMBED_RANGE
        const rate = p.getPlaybackRate?.() ?? 1
        const next = action === 'speedToggle'
          ? toggleSpeed(rate, range)
          : stepSpeed(rate, action === 'speedStepUp' ? 1 : -1, range)
        p.setPlaybackRate?.(next)
        rememberSpeed(next)
        announce(next)
      } else if (action === 'holdBack' || action === 'holdForward' || action === 'back5' || action === 'forward5') {
        // A tap skips by the configured skip length (on release); held, slow motion or fast-forward.
        e.preventDefault()
        if (!e.repeat) hold.down(action === 'holdForward' || action === 'forward5' ? 1 : -1)
      } else if (action === 'skipLength') {
        e.preventDefault()
        if (!e.repeat) nextSkip()
      } else if (action === 'speedBadge') {
        e.preventDefault()
        if (!e.repeat) toggleBadge()
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      const action = actionFor(e.key)
      if (action === 'holdBack' || action === 'holdForward' || action === 'back5' || action === 'forward5') {
        hold.up(action === 'holdForward' || action === 'forward5' ? 1 : -1)
      }
    }
    // Let go of a held key the page will never hear released.
    const onBlur = () => hold.cancel()
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      hold.cancel()
    }
  }, [])

  // Keep the keyboard on our handler even after the user clicks the video.
  // Clicking a cross-origin iframe moves focus into it, and it then swallows its
  // own key events — so ArrowUp/Down (and f/m) would stop working. When we see
  // the iframe has taken focus, pull it back to the player box; the click's own
  // action (play/pause) has already happened. This runs in fullscreen too — the
  // player box IS the fullscreen element, so refocusing it is allowed and is
  // what lets `f` reliably exit after a click landed in the video.
  useEffect(() => {
    const onBlur = () => {
      window.setTimeout(() => {
        const iframe = hostRef.current?.querySelector('iframe')
        if (iframe && document.activeElement === iframe) {
          // A click landed in the video. document-level "outside click" listeners
          // never fire for it (the cross-origin iframe swallows the mousedown), so
          // dismiss the caption menu here instead, then reclaim keyboard focus.
          setShowCaptionMenu(false)
          playerBoxRef.current?.focus()
        }
      }, 0)
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])

  // How far the caption block sits from the edge it's anchored to.
  //
  // At the bottom it has to clear a control bar. Ours comes to ~4.5rem — bottom
  // padding, the button row and the progress bar's own hit area, the same stack
  // the scrub preview measures itself against — so the old 3.5rem drew the text
  // straight through the progress track. When our bar is down there's nothing
  // left to clear and the captions drop, the way a player's do.
  //
  // YouTube's bar we can neither measure nor see the state of from out here, so
  // that one keeps a fixed clearance: 11% of the player height tracks it on big
  // players, but a short player scales the bar UP ("big mode") into that 11% —
  // hence the 5.5rem floor (measured ~73px above the bottom on a 281px-tall
  // player).
  //
  // At the top the only thing in the way is the volume HUD, which sits at 1rem
  // and stands ~2rem tall whether or not any chrome is showing — over the embed
  // YouTube's title bar wants more room than that anyway.
  // The panel over the video is a column down one side. While the controls are up
  // it stops just above the progress bar — ours has its hit area 4.375rem up,
  // YouTube's the same clearance the captions keep from it — and once they
  // fade it runs to the bottom edge. It's anchored at the top, so only its foot
  // moves: what you're reading stays put.
  const panelBottom = !chromeUp ? '0px' : ownBar ? '4.5rem' : 'max(11%, 5.5rem)'

  const captionInset = (pos: CaptionPos) => pos === 'top'
    ? (ownBar ? '3.25rem' : 'max(9%, 4rem)')
    : ownBar
      ? (chromeUp ? '4.75rem' : '1.5rem')
      : 'max(11%, 5.5rem)'
  // Rest the pointer on a word of a paused caption for its dictionary entry.
  const captionLookup = useCaptionLookup(!playing, () => playerRef.current?.playVideo())

  // The two tracks, grouped by the edge each was sent to: one block when they
  // share an edge (main first), two when they don't.
  const captionStacks = (['top', 'bottom'] as const).map((pos) => ({
    pos,
    rows: [captionLines, captionLines2].map((lines, i) =>
      (i === 0 ? captionPos : captionPos2) === pos && lines.length > 0 ? lines : null),
  })).filter((stack) => stack.rows.some(Boolean))

  const infoLang = translateTarget()
  const titleNeedsTranslate = Boolean(meta?.title && !looksWrittenIn(meta.title, infoLang))
  const descNeedsTranslate = Boolean(description && !looksWrittenIn(description, infoLang))
  const offerInfoTranslate = titleNeedsTranslate || descNeedsTranslate
  const infoHasMissing =
    infoTranslation?.status === 'done' &&
    ((titleNeedsTranslate && !infoTranslation.title) ||
      (descNeedsTranslate && !infoTranslation.description))

  const toggleInfoTranslate = async () => {
    if (infoTranslation?.status === 'loading') return
    if (infoTranslation?.status === 'done' && !infoHasMissing) {
      setShowInfoTranslated((v) => !v)
      return
    }
    const existingTitle = infoTranslation?.status === 'done' ? infoTranslation.title : undefined
    const existingDesc = infoTranslation?.status === 'done' ? infoTranslation.description : undefined
    const items: { id: string; text: string }[] = []
    if (titleNeedsTranslate && meta?.title && !existingTitle) items.push({ id: 'title', text: meta.title })
    if (descNeedsTranslate && description && !existingDesc) items.push({ id: 'description', text: description })
    if (items.length === 0) return
    setInfoTranslation({ status: 'loading' })
    try {
      const res = await apiFetch('/api/feed/comments-translate-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, target: infoLang, video_id: videoId, kind: 'info' }),
        quiet: true,
      })
      if (!res.ok) throw new Error()
      const d = await res.json()
      const got: Record<string, string> = d?.translations && typeof d.translations === 'object' ? d.translations : {}
      setInfoTranslation({
        status: 'done',
        title: typeof got.title === 'string' && got.title.trim() ? got.title : existingTitle,
        description: typeof got.description === 'string' && got.description.trim() ? got.description : existingDesc,
      })
      setShowInfoTranslated(true)
    } catch {
      setInfoTranslation({ status: 'error' })
    }
  }

  const shownInfoTitle =
    showInfoTranslated && infoTranslation?.status === 'done' && infoTranslation.title
      ? infoTranslation.title
      : (meta?.title ?? (missing ? t('Video unavailable') : '…'))
  const shownInfoDescription =
    showInfoTranslated && infoTranslation?.status === 'done' && infoTranslation.description
      ? infoTranslation.description
      : description

  const linkedInfoDescription = useMemo(
    () => (shownInfoDescription ? linkify(shownInfoDescription, seekTo) : null),
    [shownInfoDescription, seekTo],
  )

  const panelTranscriptLine = useMemo(
    () => (searching ? (i: number) => highlight(panelTranscriptRows[i].text, transcriptQuery) : undefined),
    [searching, panelTranscriptRows, transcriptQuery],
  )

  const chapterLeading = useCallback(
    (i: number) => (
      <MomentThumb time={chapterRows[i].start} width={PANEL_THUMB_W} frame={chapterRows[i].frame} storyboard={storyboard} />
    ),
    [chapterRows, storyboard],
  )

  const bookmarkLeading = useCallback(
    (i: number) => (
      <MomentThumb time={bookmarkRows[i].start} width={PANEL_THUMB_W} frame={bookmarkRows[i].frame} storyboard={storyboard}>
        {PIN_ICON}
      </MomentThumb>
    ),
    [bookmarkRows, storyboard],
  )

  const bookmarkLine = useCallback(
    (i: number) => markLine(bookmarkRows[i].note, bookmarkRows[i].text),
    [bookmarkRows],
  )

  const bookmarkEditing = useMemo(() => {
    const row = bookmarkRows.findIndex((b) => b.id === notingBookmark)
    if (row < 0) return undefined
    const b = bookmarkRows[row]
    return {
      row,
      editor: (
        <NoteBox
          note={b.note}
          label={t('Bookmark note')}
          onDone={(note) => {
            if (note !== null && note.trim() !== b.note) marksRef.current.setBookmarkNote(b.id, note)
            setNotingBookmark(null)
          }}
        />
      ),
    }
  }, [bookmarkRows, notingBookmark])

  const bookmarkTrailing = useCallback(
    (i: number) => (
      <PanelMarkActions
        noted={Boolean(bookmarkRows[i].note)}
        writing={notingBookmark === bookmarkRows[i].id}
        onWrite={() => setNotingBookmark(bookmarkRows[i].id)}
        removeLabel={t('Remove bookmark')}
        onRemove={() => marksRef.current.removeBookmark(bookmarkRows[i].id)}
      />
    ),
    [bookmarkRows, notingBookmark],
  )

  const loopOnSeek = useCallback(
    (_: number, i: number) => (marksRef.current.loops[i].active ? marksRef.current.clearLoop() : marksRef.current.useLoop(marksRef.current.loops[i].id)),
    [],
  )

  const loopLeading = useCallback(
    (i: number) => (
      <MomentThumb time={loopRows[i].start} width={PANEL_THUMB_W} frame={loopRows[i].frame} storyboard={storyboard}>
        {LOOP_START_ICON}
      </MomentThumb>
    ),
    [loopRows, storyboard],
  )

  const loopLine = useCallback(
    (i: number) => markLine(loopRows[i].note, loopRows[i].found, loopRows[i].looping ? undefined : t('not looping')),
    [loopRows],
  )

  const loopEditing = useMemo(() => {
    const row = loopRows.findIndex((l) => l.id === notingLoop)
    if (row < 0) return undefined
    const l = loopRows[row]
    return {
      row,
      editor: (
        <NoteBox
          note={l.note}
          label={t('Passage note')}
          onDone={(note) => {
            if (note !== null && note.trim() !== l.note) marksRef.current.setLoopNote(l.id, note)
            setNotingLoop(null)
          }}
        />
      ),
    }
  }, [loopRows, notingLoop])

  const loopTrailing = useCallback(
    (i: number) => (
      <PanelMarkActions
        noted={Boolean(loopRows[i].note)}
        writing={notingLoop === loopRows[i].id}
        onWrite={() => setNotingLoop(loopRows[i].id)}
        removeLabel={t('Delete passage {range}', { range: loopRows[i].when })}
        onRemove={() => marksRef.current.dropLoop(loopRows[i].id)}
      />
    ),
    [loopRows, notingLoop],
  )

  const infoTranslateButton = offerInfoTranslate ? (
    <button
      type="button"
      onClick={() => void toggleInfoTranslate()}
      disabled={infoTranslation?.status === 'loading'}
      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-shade-dd transition-colors hover:bg-white/20 hover:text-white disabled:cursor-default disabled:opacity-60"
    >
      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
        <path strokeLinecap="round" strokeLinejoin="round" d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129" />
      </svg>
      {infoTranslation?.status === 'loading'
        ? t('Translating…')
        : infoTranslation?.status === 'error'
          ? t('Couldn\'t translate — try again')
          : showInfoTranslated && infoTranslation?.status === 'done' && !infoHasMissing
            ? t('Show original')
            : t('Translate')}
    </button>
  ) : null

  // The caption + volume overlays. Rendered inside the player box, which is also
  // the fullscreen target, so they show in both windowed and fullscreen modes.
  // The panel's edge handle shows while the controls do: with our bar, as it
  // reports; over YouTube's, as our chrome does.
  const edgeHint = ownBar ? barShown : chromeUp
  const overlays = (
    <>
      {/* Caption overlay — the main track, plus the optional second (dual-
          subtitle) track, each at the edge it was sent to; sharing an edge,
          the second stacks beneath the main. See CaptionBlock for styling. */}
      {showCaptions && captionStacks.map(({ pos, rows }) => (
        <div
          key={pos}
          className="pointer-events-none absolute inset-x-0 z-10 flex flex-col gap-[2px] px-[5%]"
          // Anchored to its edge. Bottom-anchored, new lines push the stack
          // upward; top-anchored it grows downward, which is the same reading
          // order either way.
          style={{
            ...(pos === 'top' ? { top: captionInset(pos) } : { bottom: captionInset(pos) }),
            ...(panelOpen && {
              [panelSide]: PANEL_WIDTH,
              paddingLeft: CAPTION_PANEL_GAP,
              paddingRight: CAPTION_PANEL_GAP,
            }),
          }}
        >
          {/* The main track is the primary line (top); the second track sits under
              it. Now that either slot can hold any language or the AI translation,
              the pick — not the content — decides which reads on top. */}
          {rows.map((lines, i) => lines && (
            <CaptionRow key={i} panelSide={panelOpen ? panelSide : null}>
              <CaptionBlock lines={lines} size={captionSize} lookup={captionLookup} track={i} />
            </CaptionRow>
          ))}
        </div>
      ))}
      {showCaptions && <DictionaryTip lookup={captionLookup} box={playerBoxRef} />}

      {/* Mounted from its first opening until the video changes; closing hides
          it, so what its tabs held is still there when it opens again. */}
      {/* Rest the pointer on the half-oval at the middle of the video's edge,
          on the panel's side, to look at the panel. Shown while the controls
          are; there all the same when they've faded, and lit under the
          pointer. Dark with a light rim, so it reads on a bright picture and
          a dark one alike. Only where there's a pointer to rest. */}
      {!panelOpen && (
        <div
          data-testid="panel-edge"
          aria-hidden
          className={`absolute top-1/2 z-20 flex -translate-y-1/2 items-center justify-center border border-white/40 bg-black/40 text-white shadow-[0_0_6px_rgb(0_0_0/0.4)] transition-[opacity,background-color] duration-150 hover:bg-black/65 hover:opacity-100 ${
            panelSide === 'right' ? 'right-0 rounded-l-full border-r-0' : 'left-0 rounded-r-full border-l-0'
          } ${edgeHint ? 'opacity-100' : 'opacity-0'}`}
          // A share of the video's width, like the captions and the speed
          // badge: it grows with the player and in fullscreen.
          style={{ width: PEEK_TAB_W, height: PEEK_TAB_H }}
          onPointerEnter={(e) => {
            if (e.pointerType === 'touch') return
            window.clearTimeout(peekTimer.current)
            peekTimer.current = window.setTimeout(() => setPanelPeek(true), PEEK_DWELL_MS)
          }}
          onPointerLeave={() => window.clearTimeout(peekTimer.current)}
        >
          {/* A chevron towards the middle: the way the panel comes out. */}
          <svg data-testid="panel-edge-handle" style={{ width: PEEK_TAB_ICON, height: PEEK_TAB_ICON }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d={panelSide === 'right' ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} />
          </svg>
        </div>
      )}
      {(panelOpen || panelKept.length > 0) && (
        <VideoPanel
          open={panelOpen}
          onPointerLeave={(e) => { if (panelPeek && e.pointerType !== 'touch') setPanelPeek(false) }}
          boxRef={panelBoxRef}
          tabs={panelTabs}
          tab={panelTabShown}
          onTab={setPanelTab}
          side={panelSide}
          onSwapSide={() => setPanelSide((v) => (v === 'right' ? 'left' : 'right'))}
          onClose={() => { setPanelOnVideo(false); setPanelPeek(false) }}
          width={PANEL_WIDTH}
          bottom={panelBottom}
        >
          {panelKeeps('info') && (
            <PanelTab shown={panelTabShown === 'info'}>
              <div className="shrink-0 px-3 pb-1.5 pt-1">
                <div role="tablist" aria-label={t('Info & Comments')} className="flex items-center rounded-full bg-white/10 p-0.5">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={infoSubTab === 'info'}
                    title={t('Info')}
                    onClick={() => setInfoSubTab('info')}
                    className={`flex min-w-0 flex-1 cursor-pointer items-center justify-center rounded-full px-2 py-1 text-xs font-medium transition-colors ${
                      infoSubTab === 'info' ? 'bg-white text-black' : 'text-shade-cc hover:text-white'
                    }`}
                  >
                    <span className="truncate">{t('Info')}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={infoSubTab === 'comments'}
                    title={t('Comments')}
                    onClick={() => setInfoSubTab('comments')}
                    className={`flex min-w-0 flex-1 cursor-pointer items-center justify-center rounded-full px-2 py-1 text-xs font-medium transition-colors ${
                      infoSubTab === 'comments' ? 'bg-white text-black' : 'text-shade-cc hover:text-white'
                    }`}
                  >
                    <span className="truncate">{t('Comments')}</span>
                  </button>
                </div>
              </div>
              <div className="relative min-h-0 flex-1">
                {infoSubKeeps('info') && (
                  <PanelTab shown={infoSubTab === 'info'}>
                    <PanelScroll>
                      <p className="text-sm font-semibold leading-snug [overflow-wrap:anywhere]">{shownInfoTitle}</p>
                      {meta && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-shade-aa">
                          <a
                            href={`/channel/${meta.channel_id}`}
                            onClick={(e) => { if (opensElsewhere(e)) return; e.preventDefault(); onChannelClick(meta.channel_id) }}
                            className="font-medium text-white transition-colors hover:text-blue-400"
                          >
                            {meta.channel_name || t('Unknown')}
                          </a>
                          <span className="text-shade-99">·</span>
                          <span>{t('{count} views', { count: formatCount(meta.view_count) })}</span>
                          <span className="text-shade-99">·</span>
                          <span>{timeAgo(meta.published_at)}</span>
                          {meta.view_count > 0 && !meta.rough && (
                            <>
                              <span className="text-shade-99">·</span>
                              <span>{t('{count} likes', { count: formatCount(meta.like_count) })}</span>
                            </>
                          )}
                        </div>
                      )}
                      {infoTranslateButton && (
                        <div className="mt-2">{infoTranslateButton}</div>
                      )}
                      {shownInfoDescription && (
                        <div className="mt-2 whitespace-pre-wrap text-(length:--panel-body) leading-snug text-shade-dd [overflow-wrap:anywhere]">
                          {linkedInfoDescription}
                        </div>
                      )}
                    </PanelScroll>
                  </PanelTab>
                )}
                {infoSubKeeps('comments') && (
                  <PanelTab shown={infoSubTab === 'comments'}>
                    <PanelScroll padded={false}>
                      <CommentList
                        videoId={videoId}
                        feed={commentsFeed}
                        sort={commentSort}
                        onSortChange={setCommentSort}
                        onSeek={seekTo}
                        onChannelClick={onChannelClick}
                        compact
                      />
                    </PanelScroll>
                  </PanelTab>
                )}
              </div>
            </PanelTab>
          )}
          {panelKeeps('chat') && hasChat && (
            <PanelTab shown={panelTabShown === 'chat'}>
              <ChatReplay
                key={videoId}
                feed={chatFeed}
                time={curTime}
                duration={meta?.duration_seconds ?? 0}
                onSeek={seekTo}
                syncButton={{ className: FLOAT_BUTTON, icon: <SyncIcon /> }}
                onFloat={() => {
                  setChatOverlay((c) => ({ ...c, on: true }))
                  setPanelOnVideo(false)
                }}
                danmaku={danmaku.on}
                onDanmaku={() => setDanmaku((d) => ({ ...d, on: !d.on }))}
              />
            </PanelTab>
          )}
          {panelKeeps('transcript') && (
            <PanelTab shown={panelTabShown === 'transcript'}>
              <div className="flex shrink-0 items-center gap-1.5 px-3 pb-1.5 pt-1">
                {(captionLangs.length > 1 || aiTranslateAvailable) && (
                  <div className="relative max-w-[45%] shrink-0" ref={panelTranscriptLangRef}>
                    <button
                      type="button"
                      onClick={() => setShowPanelTranscriptLangMenu((o) => !o)}
                      aria-label={t('Transcript language')}
                      aria-expanded={showPanelTranscriptLangMenu}
                      title={t('Transcript language: {lang}', { lang: transcriptLangLabel })}
                      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-shade-dd transition-colors hover:bg-white/20 hover:text-white"
                    >
                      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                        <circle cx="12" cy="12" r="9" />
                        <path d="M3 12h18M12 3c2.5 2.7 2.5 15.3 0 18M12 3c-2.5 2.7-2.5 15.3 0 18" />
                      </svg>
                      <span className="truncate">{transcriptLangLabel}</span>
                      {transcriptIsAI && (
                        <span className="shrink-0 text-[10px] uppercase tracking-wide text-shade-aa">AI</span>
                      )}
                      <svg className="h-3 w-3 shrink-0 text-shade-aa" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
                      </svg>
                    </button>
                    {showPanelTranscriptLangMenu && (
                      <div className="absolute left-0 top-full z-40 mt-1.5 max-h-60 min-w-[9rem] overflow-y-auto rounded-xl bg-shade-28 py-1.5 shadow-2xl ring-1 ring-white/10">
                        {captionLangs.map((l) => {
                          const on = l.code === transcriptTrackLang
                          return (
                            <button
                              key={l.code}
                              type="button"
                              onClick={() => { setTranscriptLang(l.code); setShowPanelTranscriptLangMenu(false) }}
                              className={`flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-white/10 ${on ? 'text-white' : 'text-shade-cc'}`}
                            >
                              <span className="w-3 text-tint-3ea6ff">{on ? '✓' : ''}</span>
                              {l.label}
                            </button>
                          )
                        })}
                        {aiTranslateAvailable && (
                          <button
                            type="button"
                            onClick={() => { setTranscriptLang(AI_ZH); setShowPanelTranscriptLangMenu(false) }}
                            className={`flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-white/10 ${transcriptIsAI ? 'text-white' : 'text-shade-cc'}`}
                          >
                            <span className="w-3 text-tint-3ea6ff">{transcriptIsAI ? '✓' : ''}</span>
                            {t('Chinese')}
                            <span className="ml-auto pl-3 text-[10px] uppercase tracking-wide text-shade-99">AI</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                <div className="relative min-w-0 flex-1">
                  <svg className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-shade-99" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                    <circle cx="11" cy="11" r="7" />
                    <path strokeLinecap="round" d="M20 20l-3.5-3.5" />
                  </svg>
                  <input
                    value={transcriptQuery}
                    onChange={(e) => setTranscriptQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape') return
                      e.stopPropagation()
                      if (searching) setTranscriptQuery('')
                      else e.currentTarget.blur()
                    }}
                    placeholder={t('Search transcript')}
                    aria-label={t('Search transcript')}
                    className="w-full rounded-full bg-white/10 py-1 pl-7 pr-6 text-xs text-white placeholder:text-shade-99 focus:bg-white/15 focus:outline-none focus:ring-1 focus:ring-white/25"
                  />
                  {searching && (
                    <button
                      type="button"
                      onClick={() => setTranscriptQuery('')}
                      aria-label={t('Clear search')}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-shade-aa transition-colors hover:bg-white/15 hover:text-white"
                    >
                      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                        <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  )}
                </div>
              </div>
              <PanelRows
                rows={panelTranscriptRows}
                activeRow={panelActiveTranscriptRow}
                follow={!searching}
                onSeek={seekTo}
                busy={aiTranscriptBusy}
                line={panelTranscriptLine}
                empty={searching ? t('No lines match “{q}”.', { q: transcriptQuery.trim() }) : undefined}
              />
            </PanelTab>
          )}
          {panelKeeps('bookmarks') && (
            <PanelTab shown={panelTabShown === 'bookmarks'}>
              <div className="shrink-0 px-3 pb-1.5 pt-1">
                <div role="tablist" aria-label={marksTabLabel} className="flex items-center rounded-full bg-white/10 p-0.5">
                  {chapters.length > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeMarksSubTab === 'chapters'}
                      title={t('Chapters')}
                      onClick={() => { setMarksSubTab('chapters'); setNotingBookmark(null); setNotingLoop(null) }}
                      className={`flex min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-2 py-1 text-xs font-medium transition-colors ${
                        activeMarksSubTab === 'chapters' ? 'bg-white text-black' : 'text-shade-cc hover:text-white'
                      }`}
                    >
                      <span className="truncate">{t('Chapters')}</span>
                      <span className={`shrink-0 tabular-nums text-[0.85em] ${activeMarksSubTab === 'chapters' ? 'text-black/60' : 'text-shade-99'}`}>
                        {chapters.length}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMarksSubTab === 'bookmarks'}
                    title={t('Bookmarks')}
                    onClick={() => { setMarksSubTab('bookmarks'); setNotingLoop(null) }}
                    className={`flex min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-2 py-1 text-xs font-medium transition-colors ${
                      activeMarksSubTab === 'bookmarks' ? 'bg-white text-black' : 'text-shade-cc hover:text-white'
                    }`}
                  >
                    <span className="truncate">{t('Bookmarks')}</span>
                    {marks.bookmarks.length > 0 && (
                      <span className={`shrink-0 tabular-nums text-[0.85em] ${activeMarksSubTab === 'bookmarks' ? 'text-black/60' : 'text-shade-99'}`}>
                        {marks.bookmarks.length}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMarksSubTab === 'loops'}
                    title={t('Repeat')}
                    onClick={() => { setMarksSubTab('loops'); setNotingBookmark(null) }}
                    className={`flex min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-2 py-1 text-xs font-medium transition-colors ${
                      activeMarksSubTab === 'loops' ? 'bg-white text-black' : 'text-shade-cc hover:text-white'
                    }`}
                  >
                    <span className="truncate">{t('Repeat')}</span>
                    {marks.loops.length > 0 && (
                      <span className={`shrink-0 tabular-nums text-[0.85em] ${activeMarksSubTab === 'loops' ? 'text-black/60' : 'text-shade-99'}`}>
                        {marks.loops.length}
                      </span>
                    )}
                  </button>
                </div>
              </div>
              {activeMarksSubTab === 'chapters' ? (
                <PanelRows
                  key="chapters"
                  rows={chapterRows}
                  activeRow={activeChapter}
                  onSeek={seekTo}
                  leading={chapterLeading}
                />
              ) : activeMarksSubTab === 'bookmarks' ? (
                <PanelRows
                  key="bookmarks"
                  rows={bookmarkRows}
                  activeRow={activeBookmark}
                  onSeek={seekTo}
                  leading={bookmarkLeading}
                  empty={t('No bookmarks yet. Press {key} to mark the moment you’re at.', { key: shortcutLabel('bookmark') })}
                  line={bookmarkLine}
                  editing={bookmarkEditing}
                  trailing={bookmarkTrailing}
                />
              ) : (
                <PanelRows
                  key="loops"
                  rows={loopRows}
                  activeRow={activeLoop}
                  onSeek={loopOnSeek}
                  leading={loopLeading}
                  empty={t('No passages yet. Press {start} and {end} to mark one.', {
                    start: shortcutLabel('loopStart'), end: shortcutLabel('loopEnd'),
                  })}
                  line={loopLine}
                  editing={loopEditing}
                  trailing={loopTrailing}
                />
              )}
            </PanelTab>
          )}
          {panelKeeps('notes') && (
            <PanelTab shown={panelTabShown === 'notes'}>
              <NotesPanel
                key={videoId}
                videoId={videoId}
                getCurrentTime={getCurrentTime}
                active={panelOpen && panelTabShown === 'notes'}
                onSeek={seekTo}
              />
            </PanelTab>
          )}
          {panelKeeps('ask') && (
            <PanelTab shown={panelTabShown === 'ask'}>
              <AskPanel
                videoId={videoId}
                getCurrentTime={getCurrentTime}
                onSeek={seekTo}
                fillsPane={false}
                inPanel
                hasCaptions={captions === null || hasCaptions}
                autoShortSummary={panelOpen && panelTabShown === 'ask' && captions !== null && hasCaptions}
              />
            </PanelTab>
          )}
        </VideoPanel>
      )}

      {chatFloats && (
        <ChatOverlay
          key={videoId}
          room={playerBoxRef}
          prefs={chatOverlay}
          onPrefs={setChatOverlay}
          feed={chatFeed}
          time={curTime}
          duration={meta?.duration_seconds ?? 0}
          onSeek={seekTo}
          syncButton={{ className: FLOAT_BUTTON, icon: <SyncIcon /> }}
          onDock={() => {
            setChatOverlay((c) => ({ ...c, on: false }))
            setPanelTab('chat')
            setPanelOnVideo(true)
          }}
          onClose={() => setChatOverlay((c) => ({ ...c, on: false }))}
        />
      )}

      <SpeedBadge
        rate={() => playerRef.current?.getPlaybackRate?.() ?? 1}
        // With our bar, exactly as it shows; over YouTube's, as our chrome does.
        chrome={ownBar ? barShown : chromeUp}
        // Pushed aside by the panel when it would sit under it.
        avoid={{ rect: () => (panelOpen ? panelBoxRef.current?.getBoundingClientRect() ?? null : null), side: panelSide }}
      />

      {/* Volume HUD — a brief overlay while adjusting volume / mute by keyboard,
          unless our bar is up, where the volume already shows. chromeUp is what
          raises the bar; barShown, its report back, comes a render later. */}
      {volHint && !(ownBar && (barShown || chromeUp)) && (
        <div data-testid="volume-hint" className="pointer-events-none absolute left-1/2 top-4 z-20 flex w-max -translate-x-1/2 items-center gap-2 rounded-full bg-black/75 px-3 py-1.5 text-white shadow-lg">
          <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            {volHint.muted || volHint.vol === 0 ? (
              <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3 2.7-2.7a1 1 0 0 0-1.4-1.4L14.1 10.6l-.1.1V13.4l2.9 2.9a1 1 0 0 0 1.4-1.4L16.5 12z" />
            ) : (
              <path d="M3 9v6h4l5 5V4L7 9H3zm11.5 3a4 4 0 0 0-2.2-3.6v7.2A4 4 0 0 0 14.5 12z" />
            )}
          </svg>
          {volHint.muted ? (
            <span className="text-sm font-medium">{t('Muted')}</span>
          ) : (
            <>
              {/* As wide as the one in the volume panel, so it's the same bar. */}
              <VolumeBlocks volume={volHint.vol} className="w-[min(16.5rem,40vw)] gap-0.5" />
              <span className="w-9 text-right text-sm font-medium tabular-nums">{volHint.vol}%</span>
            </>
          )}
        </div>
      )}
    </>
  )

  // The caption switcher. Against the embed they float over
  // the player — its control bar is inside the iframe, out of reach. With our
  // own bar (local playback) they sit in its button row like any other control.
  // A video with no track of its own still gets the button, so long as this
  // server can transcribe — otherwise the offer would have nowhere to live: the
  // caption menu is the only place captions are ever chosen.
  const offerGenerate = captionLangs.length === 0 && !!gen && gen.supported !== false
  const genPct = gen && gen.duration > 0
    ? Math.min(100, Math.round((gen.covered / gen.duration) * 100)) : 0

  // Hovering CC opens the menu and clicking it turns the captions on and off,
  // the same as `c` — the speed control's arrangement. A touch has no hover, so
  // a tap still opens the menu; so does a click while there's no track to turn
  // on, since then the menu (and its offer to transcribe) is all there is.
  const captionTapRef = useRef(false)
  // A slot's edge, at the foot of its column: where that track sits is a fact
  // about the slot, so it is set beside the slot's languages.
  const captionPosRow = (label: string, cur: CaptionPos, set: (pos: CaptionPos) => void) => (
    <div
      role="group"
      aria-label={`${t('Position')}: ${label}`}
      className="mt-auto flex items-center gap-1.5 border-t border-white/10 px-3 pb-1 pt-2"
    >
      <span className="mr-auto pr-2 text-shade-cc">{t('Position')}</span>
      {(['top', 'bottom'] as const).map((pos) => (
        <button
          key={pos}
          onClick={() => set(pos)}
          className={`rounded px-2 py-0.5 capitalize ${
            cur === pos ? 'bg-white text-black' : 'bg-white/10 hover:bg-white/20'
          }`}
          aria-pressed={cur === pos}
        >
          {pos}
        </button>
      ))}
    </div>
  )
  const captionControl = (captionLangs.length > 0 || offerGenerate) && (
    <div
      ref={captionMenuRef}
      onPointerEnter={(e) => { if (e.pointerType !== 'touch') setShowCaptionMenu(true) }}
      onPointerLeave={(e) => { if (e.pointerType !== 'touch') setShowCaptionMenu(false) }}
      // The embed placement slots it into the iframe's own bottom-left button
      // row, whose buttons sit at a fixed offset.
      className={ownBar ? 'relative' : 'absolute bottom-[14px] left-[8.25rem] z-20'}
    >
      {showCaptionMenu && (
        // Two mirrored columns: Main | Second. Each lists every track the
        // video offers, plus the AI translation. No "Off" row — an empty slot
        // is off (toggle by clicking the active row). The same track can't sit
        // in both columns; picking it in the other slot moves/swaps it.
        // On our bar the button sits in the right-hand group, so the menu opens
        // leftwards from its right edge; over the embed it's at the far left.
        <div className={`absolute bottom-full ${ownBar ? 'right-0' : 'left-0'} overflow-hidden rounded-lg bg-shade-28 text-sm text-white shadow-2xl ring-1 ring-white/10`}>
          {captionLangs.length > 0 ? (
          <div className="flex">
            {([
              { title: t('Main'), cur: curMain, pick: pickMain, pos: captionPos, setPos: setCaptionPos },
              { title: t('Second'), cur: curSecond, pick: pickSecond, pos: captionPos2, setPos: setCaptionPos2 },
            ] as const).map((col, ci) => (
              <div key={col.title} className={`flex min-w-[9rem] flex-col py-1 ${ci > 0 ? 'border-l border-white/10' : ''}`}>
                <div className="px-3 py-1.5 text-xs font-medium uppercase tracking-wide text-shade-99">{col.title}</div>
                {captionLangs.map((l) => {
                  const active = col.cur === l.code
                  // A word-segment track splits into two rows: the plain label for
                  // whole sentences, and "(word-by-word)" for the reveal-as-spoken
                  // mode. Shown in both columns for any language known to carry
                  // per-word timing. Every other row is a single entry.
                  if (wordSegLangs.has(l.code)) {
                    return (
                      <Fragment key={l.code}>
                        {(['sentence', 'word'] as const).map((mode) => (
                          <button
                            key={mode}
                            onClick={() => pickMode(col.pick, col.cur, l.code, mode)}
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                          >
                            <span className="w-4 shrink-0">{active && captionMode === mode && '✓'}</span>
                            {mode === 'word' ? t('{lang} (word-by-word)', { lang: l.label }) : l.label}
                          </button>
                        ))}
                      </Fragment>
                    )
                  }
                  return (
                    <button
                      key={l.code}
                      onClick={() => col.pick(l.code)}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                    >
                      <span className="w-4 shrink-0">{active && '✓'}</span>
                      {l.label}
                    </button>
                  )
                })}
                {/* AI translation — only when the source track isn't Chinese. */}
                {aiTranslateAvailable && (
                  <button
                    onClick={() => col.pick(AI_ZH)}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                  >
                    <span className="w-4 shrink-0">{col.cur === AI_ZH && '✓'}</span>
                    {t('Chinese')}
                    <span className="ml-auto pl-2 text-xs text-shade-99">
                      {col.cur === AI_ZH && translating ? t('Translating…') : 'AI'}
                    </span>
                  </button>
                )}
                {captionPosRow(col.title, col.pos, col.setPos)}
              </div>
            ))}
          </div>
          ) : (
            /* Nothing to choose between — the only caption this video can have
               is one we make. Progress is in seconds of audio because that is
               what the work is measured in, and the cues appear as they land. */
            <div className="min-w-[13rem] py-1">
              <div className="px-3 py-1.5 text-xs font-medium uppercase tracking-wide text-shade-99">
                {t('No captions on this video')}
              </div>
              <button
                onClick={startGenerating}
                disabled={gen?.status === 'running'}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10 disabled:cursor-default disabled:hover:bg-transparent"
              >
                <span className="w-4 shrink-0">⚡</span>
                {gen?.status === 'running' ? t('Transcribing…')
                  : gen?.status === 'stalled' ? t('Resume transcribing')
                  : gen?.status === 'error' ? t('Try again')
                  : t('Generate captions')}
                <span className="ml-auto pl-2 text-xs text-shade-99">
                  {gen?.status === 'running' ? `${genPct}%` : 'AI'}
                </span>
              </button>
              {gen?.status === 'running' && (
                <div className="mx-3 mb-1.5 mt-1 h-[3px] overflow-hidden rounded-full bg-white/15">
                  <div className="h-full bg-tint-3ea6ff transition-[width] duration-500"
                       style={{ width: `${genPct}%` }} />
                </div>
              )}
              {gen?.status === 'error' && (
                <div className="px-3 pb-1.5 text-xs text-tint-f28b82">{gen.error}</div>
              )}
              {captionPosRow(t('Main'), captionPos, setCaptionPos)}
            </div>
          )}

          {/* How the block is drawn, under the two track columns because size
              applies to both of them (each column sets its own position).
              Position and size are the two things YouTube's own settings get
              wrong for a player this size: its captions are locked to the
              bottom and to a size chosen for a phone. Reset puts back both
              positions and the size, and is greyed once there's nothing to
              undo. */}
          <div className="border-t border-white/10 py-1">
            <div className="px-3 py-1.5 text-xs font-medium uppercase tracking-wide text-shade-99">{t('Display')}</div>
            <div className="flex items-center gap-1.5 px-3 py-1">
              <span className="mr-auto pr-3 text-shade-cc">{t('Size')}</span>
              <button
                onClick={() => stepCaptionSize(-1)}
                disabled={captionSize <= CAPTION_SIZE_MIN}
                className="h-6 w-6 rounded bg-white/10 leading-none hover:bg-white/20 disabled:opacity-30 disabled:hover:bg-white/10"
                title={t('Smaller')}
                aria-label={t('Smaller captions')}
              >
                −
              </button>
              <span className="w-11 text-center tabular-nums text-shade-cc">{Math.round(captionSize * 100)}%</span>
              <button
                onClick={() => stepCaptionSize(1)}
                disabled={captionSize >= CAPTION_SIZE_MAX}
                className="h-6 w-6 rounded bg-white/10 leading-none hover:bg-white/20 disabled:opacity-30 disabled:hover:bg-white/10"
                title={t('Bigger')}
                aria-label={t('Bigger captions')}
              >
                +
              </button>
            </div>
            <button
              onClick={() => {
                setCaptionPos(CAPTION_DISPLAY_DEFAULTS.pos)
                setCaptionPos2(CAPTION_DISPLAY_DEFAULTS.pos2)
                setCaptionSize(CAPTION_DISPLAY_DEFAULTS.size)
              }}
              disabled={captionDisplayIsDefault}
              className="w-full px-3 py-1.5 text-left text-shade-cc hover:bg-white/10 disabled:text-shade-66 disabled:hover:bg-transparent"
            >
              {t('Reset position and size')}
            </button>
          </div>
        </div>
      )}
      <button
        onPointerDown={(e) => { captionTapRef.current = e.pointerType === 'touch' }}
        onClick={() => {
          if (captionTapRef.current || captionLangs.length === 0) setShowCaptionMenu((o) => !o)
          else setShowCaptions((v) => !v)
          captionTapRef.current = false
        }}
        // In our row it IS a bar button — the same BAR_BUTTON as play, mute and
        // fullscreen, including its hover pill. Only the floating placement over
        // YouTube's own chrome keeps a bespoke box, because there it has to line
        // up with the iframe's row rather than ours.
        className={ownBar
          ? `group relative ${BAR_BUTTON}`
          : 'group relative flex h-11 w-11 items-center justify-center text-white'}
        title={t('Captions on / off ({key})', { key: shortcutLabel('captions') })}
        aria-pressed={showCaptions}
      >
        {/* Floating placement only: BAR_BUTTON brings its own hover pill. */}
        {!ownBar && (
          <span className="pointer-events-none absolute inset-0 m-auto h-10 w-10 rounded-full transition-colors group-hover:bg-white/10" />
        )}
        {/* YouTube's exact CC glyph (filled), sized to match the embed's
            own bottom-left buttons. A stroke-drawn version reads thinner and
            smaller even at the same 24px viewBox. */}
        <svg className="relative h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M21 3H3a2 2 0 00-2 2v14a2 2 0 002 2h18a2 2 0 002-2V5a2 2 0 00-2-2ZM3 19V5h18v14H3ZM6.972 8.346c-.631.336-1.131.881-1.466 1.526A4.6 4.6 0 005 12c-.004.74.17 1.47.506 2.128.336.645.835 1.191 1.466 1.526a2.86 2.86 0 002.066.257c.697-.178 1.294-.606 1.737-1.176a1 1 0 00-1.578-1.228c-.21.27-.444.413-.654.467a.86.86 0 01-.632-.085c-.222-.119-.453-.342-.631-.684A2.64 2.64 0 017 12a2.6 2.6 0 01.281-1.205c.177-.342.408-.565.63-.684a.86.86 0 01.632-.085c.209.054.444.197.654.467a1 1 0 001.578-1.228c-.443-.57-1.04-.998-1.737-1.176a2.86 2.86 0 00-2.066.257Zm8 0c-.631.336-1.131.881-1.466 1.526A4.6 4.6 0 0013 12c-.004.74.17 1.47.506 2.128.336.645.835 1.191 1.466 1.526a2.86 2.86 0 002.066.257c.697-.178 1.294-.606 1.737-1.176a1 1 0 00-1.578-1.228c-.21.27-.444.413-.654.467a.86.86 0 01-.632-.085c-.222-.119-.453-.342-.631-.684A2.64 2.64 0 0115 12a2.6 2.6 0 01.281-1.205c.177-.342.408-.565.63-.684a.86.86 0 01.632-.085c.209.054.444.197.654.467a1 1 0 001.578-1.228c-.443-.57-1.04-.998-1.737-1.176a2.86 2.86 0 00-2.066.257Z" />
        </svg>
        {/* Active indicator: a YouTube-style underline (no background
            circle, to match the embed's bare share / watch-later buttons). */}
        {showCaptions && (
          <span className={`pointer-events-none absolute left-1/2 h-[3px] w-[18px] -translate-x-1/2 rounded-sm bg-white ${ownBar ? 'bottom-[5px]' : 'bottom-[7px]'}`} />
        )}
      </button>
    </div>
  )

  // The panel over the video, beside CC because it's the same kind of thing:
  // text laid over the picture, on or off. Same two placements as the caption
  // button.
  // Only on our own bar: over a bare embed the chat tab's own button does it.
  const danmakuControl = ownBar && hasChat && (
    <DanmakuControl prefs={danmaku} onPrefs={setDanmaku} chat={chatFeed.state.status} buttonClass={BAR_BUTTON} />
  )
  const panelControl = (
    <button
      onClick={() => setPanelOnVideo((v) => !v)}
      className={ownBar
        ? `group relative ${BAR_BUTTON}`
        : 'group absolute bottom-[14px] left-[11rem] z-20 flex h-11 w-11 items-center justify-center text-white'}
      title={panelOnVideo
        ? t('Hide the panel ({key})', { key: shortcutLabel('videoPanel') })
        : t('Show the panel on the video ({key})', { key: shortcutLabel('videoPanel') })}
      aria-label={t('Panel on the video')}
      aria-pressed={panelOnVideo}
    >
      {!ownBar && (
        <span className="pointer-events-none absolute inset-0 m-auto h-10 w-10 rounded-full transition-colors group-hover:bg-white/10" />
      )}
      {/* A frame with a column down its right side, filled like the CC glyph:
          the picture, and the panel laid over it. */}
      <svg className="relative h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
        <path d="M21 3H3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2ZM3 19V5h11v14H3Zm13 0V5h5v14h-5Z" />
      </svg>
      {/* On: the same underline the CC button wears. */}
      {panelOnVideo && (
        <span className={`pointer-events-none absolute left-1/2 h-[3px] w-[18px] -translate-x-1/2 rounded-sm bg-white ${ownBar ? 'bottom-[5px]' : 'bottom-[7px]'}`} />
      )}
    </button>
  )

  // Bookmark + A–B repeat, as buttons.
  //
  // The keyboard already does all of this (`b`, `[`, `]`, `\\`) and does it
  // faster — but a feature that only exists on a shortcut is one you have to
  // have been told about, and these two are the only marks on the bar you can't
  // otherwise put there. Same two placements as the caption and YouTube buttons:
  // in our row when we own the bar, floating over YouTube's chrome when we
  // don't, there sitting just right of the panel button.
  //
  // Each opens its menu on hover and acts on a click, the way CC does: the
  // bookmark button marks (or clears) this moment, the repeat button turns the
  // repeat on or off (toggleRepeat). A touch has no hover, so there a tap opens
  // the menu instead, and the menu's own rows do what the click would have.
  const MARK_BUTTON_FLOAT = 'group relative flex h-11 w-11 items-center justify-center text-white'
  const bookmarkMenuRef = useRef<HTMLDivElement>(null)
  const loopMenuRef = useRef<HTMLDivElement>(null)
  // A note being written in the bookmark or repeat menu: the pointer leaving
  // doesn't shut the menu then, or the note would go with it.
  const menuNoteOpen = useRef(false)
  // And once it's done, the menu does what the pointer leaving would have done
  // — unless the pointer is still over it, or a tap opened it.
  const noteWritten = (writing: boolean, box: HTMLElement | null, byTap: boolean, close: () => void) => {
    menuNoteOpen.current = writing
    if (!writing && !byTap && !box?.matches(':hover')) close()
  }
  const bookmarkTapRef = useRef(false)
  const loopTapRef = useRef(false)
  const hoverMenu = (set: (open: boolean) => void) => ({
    onPointerEnter: (e: ReactPointerEvent) => { if (e.pointerType !== 'touch') set(true) },
    onPointerLeave: (e: ReactPointerEvent) => { if (e.pointerType !== 'touch') set(false) },
  })
  const chapterMenuRef = useRef<HTMLDivElement>(null)
  // The chapter playing, as YouTube shows it after the clock, between ‹ and ›
  // for the previous and next: pressed, it
  // opens the panel on Chapters (or, already open there, closes it); hovered,
  // it lists them, the way the bookmark button does. Only on our own bar —
  // over the plain embed, YouTube's bar has its own — and only where the bar
  // is wide enough to say more than "• ›" (under 50rem, the clock and the
  // buttons leave it a few pixels).
  // Hovering reads the play head afresh, so the list opens on the chapter
  // just sought to rather than the one the tick last saw.
  const shownChapter = chapters[barChapter] ?? chapters[0]
  // ‹ and › beside it: the previous and next chapter. Like YouTube's previous
  // button, ‹ a few seconds into a chapter goes back to its start first.
  // Paused stays paused: this moves the play head and nothing else.
  const stepChapter = (dir: 1 | -1) => {
    const p = playerRef.current
    if (!p || !chapters.length) return
    const now = p.getCurrentTime()
    const i = Math.max(0, chapters.indexOf(chapterAt(chapters, now) as Chapter))
    const to = dir > 0 ? i + 1 : now - chapters[i].start > CHAPTER_RESTART_S ? i : i - 1
    if (to < 0 || to >= chapters.length) return
    p.seekTo(chapters[to].start, true)
    setBarChapter(to)
  }
  const chapterArrow = 'flex h-10 w-7 shrink-0 items-center justify-center rounded-full text-white/90 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent'
  const chapterControl = ownBar && shownChapter && (
    <div ref={chapterMenuRef} className="relative hidden min-w-0 items-center @[50rem]/controls:flex" {...hoverMenu((open) => {
      if (open) readBarChapter()
      setShowChapterMenu(open)
    })}>
      <button
        onClick={() => stepChapter(-1)}
        aria-label={t('Previous chapter')}
        title={t('Previous chapter')}
        data-testid="chapter-prev"
        className={chapterArrow}
      >
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 6l-6 6 6 6" />
        </svg>
      </button>
      <button
        onClick={() => {
          setShowChapterMenu(false)
          if (panelShows('bookmarks') && activeMarksSubTab === 'chapters') setPanelOnVideo(false)
          else { setPanelTab('bookmarks'); setMarksSubTab('chapters'); setPanelOnVideo(true) }
        }}
        aria-haspopup="menu"
        aria-expanded={showChapterMenu}
        aria-pressed={panelShows('bookmarks') && activeMarksSubTab === 'chapters'}
        aria-label={t('Chapters')}
        data-testid="chapter-button"
        className="flex h-10 min-w-0 items-center gap-1 rounded-full px-2 text-sm text-white/90 transition-colors hover:bg-white/10 hover:text-white"
      >
        <span className="truncate">{shownChapter.title}</span>
      </button>
      <button
        onClick={() => stepChapter(1)}
        disabled={barChapter >= chapters.length - 1}
        aria-label={t('Next chapter')}
        title={t('Next chapter')}
        data-testid="chapter-next"
        className={chapterArrow}
      >
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 6l6 6-6 6" />
        </svg>
      </button>
      {showChapterMenu && (
        <ChapterMenu
          rows={chapterRows}
          active={barChapter}
          storyboard={storyboard}
          onSeek={seekTo}
          onClose={() => setShowChapterMenu(false)}
          within={chapterMenuRef}
          room={playerBoxRef}
        />
      )}
    </div>
  )
  const marksControls = (
    <div className={ownBar ? 'flex min-w-0 items-center' : 'absolute bottom-[14px] left-[13.75rem] z-20 flex items-center'}>
      <div ref={bookmarkMenuRef} className="relative" {...hoverMenu((open) => {
        if (!open && menuNoteOpen.current) return
        setShowBookmarkMenu(open)
        setBookmarkMenuByTap(false)
      })}>
      <button
        onPointerDown={(e) => { bookmarkTapRef.current = e.pointerType === 'touch' }}
        onClick={() => {
          if (bookmarkTapRef.current) { setShowBookmarkMenu((o) => !o); setBookmarkMenuByTap(true) }
          else marks.toggleBookmarkHere()
          bookmarkTapRef.current = false
        }}
        aria-haspopup="menu"
        aria-expanded={showBookmarkMenu}
        className={ownBar ? BAR_BUTTON : MARK_BUTTON_FLOAT}
        // The one press both makes a bookmark and clears it, so it says which
        // one it's about to do. Standing on a mark is a thing you arrive at by
        // clicking its tick, which seeks exactly to it — so clearing one is
        // click the tick, press this, and the button has already changed to
        // tell you that's what it will do.
        title={marks.markHere
          ? t('Clear this bookmark ({key})', { key: shortcutLabel('bookmark') })
          : t('Bookmark this moment ({key})', { key: shortcutLabel('bookmark') })}
        aria-label={marks.markHere ? t('Clear this bookmark') : t('Bookmark this moment')}
        aria-pressed={marks.markHere}
      >
        {!ownBar && (
          <span className="pointer-events-none absolute inset-0 m-auto h-10 w-10 rounded-full transition-colors group-hover:bg-white/10" />
        )}
        {/* Filled while you're standing on one, outlined while you aren't — the
            same solid-vs-hollow the pin by the Info / Comments switch uses. */}
        <svg className="relative h-6 w-6" viewBox="0 0 24 24" aria-hidden>
          {marks.markHere
            ? <path fill="currentColor" d="M17 3H7a2 2 0 0 0-2 2v16l7-3.5 7 3.5V5a2 2 0 0 0-2-2z" />
            : <path fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" d="M17 3H7a2 2 0 0 0-2 2v16l7-3.5 7 3.5V5a2 2 0 0 0-2-2z" />}
        </svg>
      </button>
      {showBookmarkMenu && (
        <BookmarkMenu
          rows={bookmarkRows}
          storyboard={storyboard}
          markHere={marks.markHere}
          onSeek={seekTo}
          onRemove={marks.removeBookmark}
          onNote={marks.setBookmarkNote}
          onWriting={(writing) => noteWritten(writing, bookmarkMenuRef.current, bookmarkMenuByTap, () => setShowBookmarkMenu(false))}
          onToggleHere={bookmarkMenuByTap ? marks.toggleBookmarkHere : undefined}
          onClose={() => setShowBookmarkMenu(false)}
          within={bookmarkMenuRef}
        />
      )}
      </div>
      <div ref={loopMenuRef} className="relative" {...hoverMenu((open) => {
        if (!open && menuNoteOpen.current) return
        setShowLoopMenu(open)
        setLoopMenuByTap(false)
      })}>
      <button
        onPointerDown={(e) => { loopTapRef.current = e.pointerType === 'touch' }}
        onClick={() => {
          if (loopTapRef.current) { setShowLoopMenu((o) => !o); setLoopMenuByTap(true) }
          else marks.toggleRepeat()
          loopTapRef.current = false
        }}
        // On or off; which passage is the menu's question. It used to cycle —
        // pin one end, pin the other, clear — but once a video can hold several
        // passages the question stopped being "what's the next step" and became
        // "which one", and that has as many answers as you've marked. The cycle
        // lives on in the keyboard, which is where it was always faster.
        // `relative` because the badge and underline below are positioned
        // against it, and BAR_BUTTON doesn't bring its own — without it they
        // resolve against the control bar instead and paint themselves across
        // the bottom middle of the video. (The caption button already adds it
        // for the same reason; MARK_BUTTON_FLOAT has it built in.)
        className={`relative ${ownBar ? BAR_BUTTON : MARK_BUTTON_FLOAT}`}
        title={
          marks.loopStage === 'idle' ? t('Repeat A–B ([)')
            : marks.loopStage === 'arming' ? (marks.loop.a === null ? t('Repeat A–B: the start ([) is still open') : t('Repeat A–B: the end (]) is still open'))
              : t('Repeat A–B (\\ stops it)')
        }
        aria-haspopup="menu"
        aria-expanded={showLoopMenu}
        // Whether it's repeating, not how far along the pinning is: one end
        // pinned already repeats, from the start of the video or to the end.
        aria-pressed={marks.looping}
      >
        {!ownBar && (
          <span className="pointer-events-none absolute inset-0 m-auto h-10 w-10 rounded-full transition-colors group-hover:bg-white/10" />
        )}
        <svg className="relative h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z" />
        </svg>
        {/* Armed, it says which end the next press pins — the one thing the
            stage alone can't tell you, and otherwise only a tooltip would.
            Repeating, it takes the caption button's underline. Both at once is
            the ordinary state of a one-ended loop: it runs, and the next press
            still pins the other end. Both in white: the loop wears no colour of
            its own anywhere, on the bar or here. */}
        {marks.loopStage === 'arming' && (
          <span className={`pointer-events-none absolute text-[10px] font-bold leading-none ${ownBar ? 'bottom-[3px] right-[7px]' : 'bottom-[5px] right-[5px]'}`}>
            {marks.loop.a === null ? 'A' : 'B'}
          </span>
        )}
        {marks.looping && (
          <span className={`pointer-events-none absolute left-1/2 h-[3px] w-[18px] -translate-x-1/2 rounded-sm bg-white ${ownBar ? 'bottom-[5px]' : 'bottom-[7px]'}`} />
        )}
      </button>
      {showLoopMenu && (
        <LoopMenu
          loops={marks.loops}
          duration={meta?.duration_seconds ?? 0}
          stage={marks.loopStage}
          storyboard={storyboard}
          frameAt={momentFrame}
          textAt={foundAt}
          onPin={marks.pinLoopEnd}
          onUse={marks.useLoop}
          onDrop={marks.dropLoop}
          onNote={marks.setLoopNote}
          onWriting={(writing) => noteWritten(writing, loopMenuRef.current, loopMenuByTap, () => setShowLoopMenu(false))}
          onStop={marks.clearLoop}
          onNew={marks.newLoop}
          onClose={() => setShowLoopMenu(false)}
          within={loopMenuRef}
          tapped={loopMenuByTap}
        />
      )}
      </div>
      {chapterControl}
    </div>
  )

  // Beside the Info / Comments switch rather than on the player: it decides
  // how the details scroll, so it lives with them, and it's there whether or
  // not the player's chrome is awake.
  const pinButton = (
    <button
      onClick={() => setPinned((p) => !p)}
      className={`pointer-events-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-shade-27 text-white transition-colors hover:bg-shade-3f ${
        stuck ? 'shadow-lg shadow-black/60 ring-1 ring-white/10' : ''
      }`}
      title={pinned
        ? t('Unpin — scroll the whole page ({key})', { key: shortcutLabel('pin') })
        : t('Pin — keep the video in view ({key})', { key: shortcutLabel('pin') })}
      aria-pressed={pinned}
    >
      {pinned ? (
        <svg className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor">
          <path d="M16 3a1 1 0 0 1 .117 1.993L16 5v4.764l1.447 2.895c.55 1.098-.2 2.38-1.41 2.34L16 15h-3v5a1 1 0 0 1-1.993.117L11 20v-5H8c-1.23.05-2.02-1.2-1.51-2.28l.063-.125L8 9.764V5a1 1 0 0 1-.117-1.993L8 3h8z" />
        </svg>
      ) : (
        <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v5M8 9.5V5h8v4.5l1.5 3H6.5L8 9.5z" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 4l16 16" />
        </svg>
      )}
    </button>
  )

  // The next video as a button in the bar, so you can move on WITHOUT sitting
  // through the end — the same suggestion the end-of-video card makes, from the
  // same request, which is why hovering shows the very card you'd otherwise
  // have waited for. Absent when there's nothing ahead: a button that can't go
  // anywhere is worse than no button.
  const nextButton = nextUp && (
    <div className="group/next relative flex items-center">
      <button
        onClick={() => window.dispatchEvent(new CustomEvent<VideoItem>('app:watch', { detail: nextUp }))}
        className={BAR_BUTTON}
        // No `title`: the popup below IS the tooltip, and the native one would
        // arrive a second later, on top of it, saying the same thing.
        aria-label={`Next: ${nextUp.title}`}
        data-testid="next-button"
      >
        <svg className="h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M6 18l8.5-6L6 6v12zM16 6h2v12h-2z" />
        </svg>
      </button>
      {/* What you'd be going to. Anchored to the button's left edge and above
          the bar; pointer-events-none so it can hang over the video without
          ever eating a click meant for the player. */}
      <div
        data-testid="next-preview"
        className="pointer-events-none absolute bottom-full left-0 mb-3 w-56 origin-bottom-left scale-95 overflow-hidden rounded-xl bg-shade-28 opacity-0 shadow-lg ring-1 ring-white/10 transition-all duration-150 group-hover/next:scale-100 group-hover/next:opacity-100 group-focus-within/next:scale-100 group-focus-within/next:opacity-100"
      >
        <div className="relative aspect-video w-full bg-black">
          {nextUp.thumbnail_url && (
            <img src={nextUp.thumbnail_url} alt="" className="h-full w-full object-cover" />
          )}
          {nextUp.duration_seconds > 0 && (
            <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1 py-0.5 text-[11px] font-medium text-white">
              {formatTime(nextUp.duration_seconds)}
            </span>
          )}
        </div>
        <div className="px-2.5 py-2">
          <p className="text-[11px] font-medium uppercase tracking-wide text-shade-aa">
            {t('Next from {channel}', { channel: nextUp.channel_name || meta?.channel_name || t('this channel') })}
          </p>
          <p className="mt-0.5 text-sm font-medium leading-snug text-white line-clamp-2">
            {nextUp.title}
          </p>
        </div>
      </div>
    </div>
  )

  // Hand the video over to youtube.com at the moment you're on.
  //
  // The timestamp is read off the player at CLICK time rather than tracked in
  // state: a value wanted once per click doesn't earn a subscription that
  // re-renders this page four times a second. It works for a downloaded file
  // too — playerRef holds localPlayer there, and the position means the same
  // thing in the copy on YouTube.
  const youtubeButton = (
    <button
      onClick={() => {
        const p = playerRef.current
        const at = Math.max(0, Math.floor(p?.getCurrentTime() ?? 0))
        // Pause on the way out. The overlay keeps playing behind the new tab
        // otherwise, and two copies of the same audio is a worse greeting than
        // having to press play again.
        p?.pauseVideo()
        window.open(onYouTube(`${youtubeUrl}&t=${at}s`), '_blank', 'noopener,noreferrer')
      }}
      // Two placements: a button in our row, or a floating pill in the
      // bottom-right corner over YouTube's chrome, on the button-row line so it
      // clears the progress scrubber.
      className={ownBar
        ? BAR_BUTTON
        : 'absolute bottom-2 right-2 z-20 rounded-full bg-black/60 p-2 text-white transition-colors hover:bg-black/80'}
      title={t('Open on YouTube at this moment')}
    >
      <svg className="h-6 w-6" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
        <path d="M23.5 6.2a3 3 0 0 0-2.12-2.12C19.5 3.55 12 3.55 12 3.55s-7.5 0-9.38.53A3 3 0 0 0 .5 6.2C0 8.08 0 12 0 12s0 3.92.5 5.8a3 3 0 0 0 2.12 2.12c1.88.53 9.38.53 9.38.53s7.5 0 9.38-.53a3 3 0 0 0 2.12-2.12C24 15.92 24 12 24 12s0-3.92-.5-5.8zM9.55 15.57V8.43L15.82 12l-6.27 3.57z" />
      </svg>
    </button>
  )

  // The pieces of the details' header, laid out below.
  const titleEl = (
    <h1 className="text-lg md:text-xl font-semibold leading-snug text-white [overflow-wrap:anywhere]">
      {shownInfoTitle}
    </h1>
  )
  const statsEl = (
    <div hidden={!isDesktopViewport && activeTab !== 'info'} className="mt-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-shade-aa">
        {meta && (
          <>
            {meta.channel_thumbnail && (
              <a
                href={`/channel/${meta.channel_id}`}
                onClick={(e) => { if (opensElsewhere(e)) return; e.preventDefault(); onChannelClick(meta.channel_id) }}
                className="flex-shrink-0"
                title={meta.channel_name || t('Channel')}
              >
                <img
                  src={meta.channel_thumbnail}
                  alt=""
                  className="w-8 h-8 rounded-full object-cover bg-shade-3a"
                />
              </a>
            )}
            {/* The subscribers under the name, as YouTube has them; hidden
                until known. */}
            <div className="flex min-w-0 flex-col">
              <a
                href={`/channel/${meta.channel_id}`}
                onClick={(e) => { if (opensElsewhere(e)) return; e.preventDefault(); onChannelClick(meta.channel_id) }}
                className="font-medium text-white hover:text-blue-400 transition-colors"
              >
                {meta.channel_name || t('Unknown')}
              </a>
              {!!meta.channel_subscribers && (
                <span className="text-xs text-shade-99">
                  {t('{count} subscribers', { count: formatCount(meta.channel_subscribers) })}
                </span>
              )}
            </div>
            <span className="text-shade-99">·</span>
            <span>{t('{count} views', { count: formatCount(meta.view_count) })}</span>
            <span className="text-shade-99">·</span>
            <span>{timeAgo(meta.published_at)}</span>
            {meta.view_count > 0 && !meta.rough && (
              <>
                <span className="text-shade-99">·</span>
                <span>{t('{count} likes', { count: formatCount(meta.like_count) })}</span>
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
  const switchTabs: { key: DetailsTab; label: string; icon: React.ReactNode }[] = [
    { key: 'info', label: t('Info'), icon: TAB_ICONS.info },
    { key: 'comments', label: t('Comments'), icon: TAB_ICONS.comments },
    ...(panelsAsTabs && hasCaptions ? [
      { key: 'transcript' as const, label: t('Transcript'), icon: TAB_ICONS.transcript },
      { key: 'ask' as const, label: t('Ask AI'), icon: TAB_ICONS.ask },
    ] : []),
  ]
  // What the transcript and Ask AI panels show — in the right column beside
  // the details, or, as tabs (see panelsAsTabs), inside the details column.
  const panelBody = (
    <>
      {showTranscript && (<>
      {/* Pick the language and search the lines. */}
      <div className="mb-2 flex items-center gap-2">
        {(captionLangs.length > 1 || aiTranslateAvailable) && (
          <div className="relative shrink-0" ref={transcriptLangRef}>
            <button
              onClick={() => setShowTranscriptLangMenu((o) => !o)}
              aria-label={t('Transcript language')}
              // The current language lives in the menu's tick; the header is
              // tight, so the button is just the icon, named on hover.
              title={t('Transcript language: {lang}', { lang: transcriptLangLabel })}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-shade-aa transition-colors hover:bg-white/10 hover:text-white"
            >
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <circle cx="12" cy="12" r="9" />
                <path d="M3 12h18M12 3c2.5 2.7 2.5 15.3 0 18M12 3c-2.5 2.7-2.5 15.3 0 18" />
              </svg>
            </button>
            {showTranscriptLangMenu && (
              <div className="absolute left-0 top-full z-40 mt-2 min-w-[9rem] rounded-xl bg-shade-28 py-1.5 shadow-2xl ring-1 ring-white/10">
                {captionLangs.map((l) => {
                  const on = l.code === transcriptTrackLang
                  return (
                    <button
                      key={l.code}
                      onClick={() => { setTranscriptLang(l.code); setShowTranscriptLangMenu(false) }}
                      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-white/10 ${on ? 'text-white' : 'text-shade-cc'}`}
                    >
                      <span className="w-3.5 text-tint-3ea6ff">{on ? '✓' : ''}</span>
                      {l.label}
                    </button>
                  )
                })}
                {/* The AI translation, same offer the caption menu makes:
                    only when the source isn't already Chinese. */}
                {aiTranslateAvailable && (
                  <button
                    onClick={() => { setTranscriptLang(AI_ZH); setShowTranscriptLangMenu(false) }}
                    className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-white/10 ${transcriptIsAI ? 'text-white' : 'text-shade-cc'}`}
                  >
                    <span className="w-3.5 text-tint-3ea6ff">{transcriptIsAI ? '✓' : ''}</span>
                    {t('Chinese')}
                    <span className="ml-auto pl-3 text-[10px] uppercase tracking-wide text-shade-99">AI</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        <div className="relative flex-1">
          <svg className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-shade-99" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
            <circle cx="11" cy="11" r="7" />
            <path strokeLinecap="round" d="M20 20l-3.5-3.5" />
          </svg>
          <input
            value={transcriptQuery}
            onChange={(e) => setTranscriptQuery(e.target.value)}
            // Esc clears the search; on an already-empty field it just gives
            // the keyboard back to the player instead of doing nothing.
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return
              e.stopPropagation()
              if (searching) setTranscriptQuery('')
              else e.currentTarget.blur()
            }}
            placeholder={t('Search transcript')}
            className="w-full rounded-full bg-shade-12 py-1.5 pl-9 pr-8 text-sm text-white ring-1 ring-white/10 placeholder:text-shade-88 focus:outline-none focus:ring-white/25"
          />
          {searching && (
            <button
              onClick={() => setTranscriptQuery('')}
              aria-label={t('Clear search')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1 text-shade-99 transition-colors hover:bg-white/10 hover:text-white"
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
        </div>
      </div>

      <div className={`relative ${fillsPane ? 'lg:min-h-0 lg:flex-1' : ''}`}>
        <div
          ref={transcriptRef}
          onScroll={transcriptFlows ? undefined : onTranscriptScroll}
          className={`rounded-xl bg-shade-1a p-2 ${
            transcriptFlows ? '' : `overflow-y-auto ${fillsPane ? 'h-full' : 'max-h-[34rem]'}`
          }`}
        >
          {visibleRows.map(({ s, i }) => (
            <button
              key={`${s.start}-${i}`}
              ref={i === activeRow ? activeRowRef : undefined}
              onClick={() => { setFollowing(true); seekTo(s.start) }}
              className={`flex w-full gap-3 rounded-lg px-2 py-1.5 text-left transition-colors ${
                i === activeRow ? 'bg-white/10' : 'hover:bg-white/5'
              }`}
            >
              <span className="shrink-0 pt-px font-mono text-xs tabular-nums text-tint-3ea6ff">
                {formatTime(s.start)}
              </span>
              <span className={`text-sm leading-relaxed [overflow-wrap:anywhere] ${i === activeRow ? 'text-white' : 'text-shade-cc'}`}>
                {highlight(s.text, transcriptQuery)}
              </span>
            </button>
          ))}
          {searching && !visibleRows.length && (
            <p className="px-2 py-3 text-sm text-shade-99">{t('No lines match “{q}”.', { q: transcriptQuery.trim() })}</p>
          )}
          {/* The AI transcript fills in batch by batch, so say so rather than
              letting a partial read look like the whole thing. */}
          {aiTranscriptBusy && (
            <p className="px-2 py-3 text-sm text-shade-99">{t('Translating…')}</p>
          )}
        </div>

        {/* Floats in the list's bottom-right corner (outside the scroll box,
            so it stays put) only while the reader has scrolled off the play
            head. Flowing (a tab), the list is as long as the transcript, so
            the same button joins back-to-top at the bottom of the column
            instead — see syncOffered. */}
        {!transcriptFlows && !following && !searching && (
          <button
            onClick={() => { setFollowing(true); centerActiveRow() }}
            aria-label={t('Sync to video')}
            title={t('Sync to video')}
            className={`absolute bottom-3 right-5 ${FLOAT_BUTTON}`}
          >
            <SyncIcon />
          </button>
        )}
      </div>
      </>)}

      {showAsk && (
        <AskPanel
          videoId={videoId}
          getCurrentTime={getCurrentTime}
          onSeek={seekTo}
          fillsPane={fillsPane}
          autoShortSummary={captions !== null && hasCaptions}
        />
      )}
    </>
  )
  const likeDislikePill = meta && onRate && (
    <div className="inline-flex h-9 shrink-0 items-center rounded-full bg-shade-27">
      <button
        type="button"
        onClick={() => onRate(meta, rating === 'like' ? 'none' : 'like')}
        aria-pressed={rating === 'like'}
        aria-label={rating === 'like' ? t('Unlike') : t('Like')}
        title={rating === 'like' ? t('Unlike') : t('Like')}
        className={`flex h-full cursor-pointer items-center gap-1.5 rounded-l-full pl-3.5 pr-3 text-sm font-medium transition-colors hover:bg-shade-3f ${
          rating === 'like' ? 'text-white' : 'text-shade-dd hover:text-white'
        }`}
      >
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill={rating === 'like' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M14 9V5a3 3 0 00-3-3l-4 9v11h11.28a2 2 0 002-1.7l1.38-9a2 2 0 00-2-2.3H14zM7 22H4a2 2 0 01-2-2v-7a2 2 0 012-2h3" />
        </svg>
        {shownLikeCount > 0 && <span className="tabular-nums">{formatCount(shownLikeCount)}</span>}
      </button>
      <span aria-hidden className="h-5 w-px bg-white/15" />
      <button
        type="button"
        onClick={() => onRate(meta, rating === 'dislike' ? 'none' : 'dislike')}
        aria-pressed={rating === 'dislike'}
        aria-label={rating === 'dislike' ? t('Remove dislike') : t('Dislike')}
        title={rating === 'dislike' ? t('Remove dislike') : t('Dislike')}
        className={`flex h-full cursor-pointer items-center rounded-r-full pl-3 pr-3.5 text-sm font-medium transition-colors hover:bg-shade-3f ${
          rating === 'dislike' ? 'text-white' : 'text-shade-dd hover:text-white'
        }`}
      >
        <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill={rating === 'dislike' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M10 15v4a3 3 0 003 3l4-9V2H5.72a2 2 0 00-2 1.7l-1.38 9a2 2 0 002 2.3H10zM17 2h3a2 2 0 012 2v7a2 2 0 01-2 2h-3" />
        </svg>
      </button>
    </div>
  )

  const pinnedStack = (
    <>
      {/* The switch and the video's actions ride along as you scroll, like
          the back-to-top button: a zero-height sticky layer at the top of the
          column, so they take no room in the flow and hang down over the
          right of the header below. The header leaves them that much room,
          measured, since their width moves with the language.
          items-start: a zero-height row stretches its children to zero, which
          once left the switch's track a sliver and its halves bare. */}
      <div className="pointer-events-none sticky top-3 z-20 flex h-0 items-start justify-end">
      <div ref={floatRef} className="flex flex-col items-end gap-2">
        {/* The switch, then the pin at its right. */}
        <div className="flex items-center gap-2">
        {/* The top bar's Videos / Shorts switch, copied: one track, the choice
            lit inside it. Nothing on a tab changes size when it lights — the
            weight stays put and the chevron's room is kept even while it's
            hidden — so switching never shifts the row; two tabs also get
            equal columns, so the track is the same whichever half is lit.
            Its words come and go with the actions' below: same breakpoint,
            and gone while scrolled, leaving the icons. */}
        <div
          role="tablist"
          ref={sortRef}
          className={`pointer-events-auto relative grid shrink-0 ${switchTabs.length === 2 ? 'grid-cols-2' : 'grid-flow-col'} rounded-full bg-shade-27 p-0.5 text-sm font-medium transition-shadow ${
            stuck ? 'shadow-lg shadow-black/60 ring-1 ring-white/10' : ''
          }`}
        >
          {switchTabs.map(({ key, label, icon }) => {
            const lit = activeTab === key
            // A press on the lit Comments tab means "sort" rather than "go
            // here"; its chevron is what says the press changed.
            const sorts = key === 'comments'
            return (
              <button
                key={key}
                role="tab"
                aria-selected={lit}
                aria-label={label}
                title={label}
                aria-haspopup={sorts && lit ? 'menu' : undefined}
                aria-expanded={sorts && lit ? showSortMenu : undefined}
                onClick={() => {
                  if (sorts && lit) setShowSortMenu((o) => !o)
                  else { switchTab(key); setShowSortMenu(false) }
                }}
                // Four tabs sit closer, to leave the title beside them on a
                // phone some room.
                className={`flex items-center justify-center gap-1.5 rounded-full py-1.5 transition-colors ${
                  switchTabs.length === 2 ? 'px-3' : 'px-2.5'
                } ${lit ? 'bg-white text-black' : 'text-shade-aa hover:text-white'}`}
              >
                {icon}
                {!stuck && <span className={labelled.text}>{label}</span>}
                {sorts && (
                  <svg
                    className={`-mx-0.5 h-4 w-4 shrink-0 ${lit ? '' : 'invisible'}`}
                    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
                  </svg>
                )}
              </button>
            )
          })}
          {showSortMenu && (
            <div role="menu" className="absolute right-0 top-full z-40 mt-2 min-w-[9rem] rounded-xl bg-shade-28 py-1.5 shadow-2xl ring-1 ring-white/10">
              {([['top', t('Top')], ['new', tc('sort', 'Newest')]] as const).map(([key, label]) => (
                <button
                  key={key}
                  role="menuitemradio"
                  aria-checked={commentSort === key}
                  onClick={() => { setCommentSort(key); setShowSortMenu(false) }}
                  className="flex w-full items-center gap-3 px-4 py-2 text-left text-sm text-white transition-colors hover:bg-white/10"
                >
                  <svg className={`h-4 w-4 ${commentSort === key ? '' : 'invisible'}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                  </svg>
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        {pinButton}
        </div>

        {/* The actions, pinned under the switch, on every tab: they're how the
            side panel opens and closes, and a press shouldn't depend on which
            tab you're reading. Scrolled, they drop their words and keep their
            icons — the labels are for the first look, and the pinned stack
            shouldn't cover more of what you're reading than it has to. */}
        {meta && (
          <div className="pointer-events-auto flex items-center gap-2">
            {!stuck && likeDislikePill}
            <div className="relative" ref={saveRef}>
              <button
                ref={saveMenu.anchorRef}
                onClick={() => setShowSavePanel((o) => !o)}
                aria-label={saved ? t('Saved') : t('Save')}
                title={saved ? t('Saved') : t('Save')}
                className={`flex h-9 items-center justify-center gap-2 rounded-full bg-shade-27 text-sm font-medium text-white transition-colors hover:bg-shade-3f ${
                  stuck ? 'w-9 shadow-lg shadow-black/60 ring-1 ring-white/10' : labelled.pill
                }`}
              >
                <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill={saved ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z" />
                </svg>
                {!stuck && <span className={labelled.text}>{saved ? t('Saved') : t('Save')}</span>}
              </button>
              {/* Opens leftwards, since the stack sits at the column's right
                  edge. It goes above the button when there's no room below:
                  pinned near the foot of a short window, or scrolled down to it. */}
              {showSavePanel && inPortal(
                <div
                  ref={saveMenu.menuRef}
                  style={saveMenu.menuStyle}
                  className={`${MENU_LAYER} flex flex-col overflow-y-auto overscroll-contain rounded-xl bg-shade-28 py-2 shadow-2xl ring-1 ring-white/10`}
                >
                  <SaveToPlaylist video={meta} onBack={() => setShowSavePanel(false)} />
                </div>,
              )}
            </div>

            {/* The rest, labelled with Save or not at all (see `labelled`).
                Scrolled, every action is an icon. Each one's full name is
                its tooltip. */}
            {actions.map(({ key, label, icon, active, disabled, onClick }) => (
              <button
                key={key}
                onClick={onClick}
                disabled={disabled}
                aria-pressed={active}
                aria-label={label}
                title={label}
                className={`flex h-9 items-center justify-center gap-2 rounded-full text-sm font-medium transition-colors disabled:cursor-default disabled:text-shade-aa disabled:hover:bg-shade-27 ${
                  active ? 'bg-white text-black' : 'bg-shade-27 text-white hover:bg-shade-3f'
                } ${stuck ? 'w-9 shadow-lg shadow-black/60 ring-1 ring-white/10' : labelled.pill}`}
              >
                {icon}
                {!stuck && <span className={labelled.text}>{label}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      </div>
    </>
  )

  return (
    // Mobile pinned: a fixed column where the player stays put and the details
    // scroll on their own. Desktop: a min-h-full flex column with the player
    // capped so the slim title/stats/actions bar stays in view below it.
    <div className={effectivePinned ? 'flex h-full flex-col' : isDesktopViewport ? 'flex min-h-full flex-col' : 'w-full'}>
      {/* Full-bleed player: full width, square corners, no side padding. Keeps its
          natural 16:9 height (capped on desktop so the header bar underneath
          stays visible even on 16:9 windows and after exiting fullscreen).
          Focusable + the fullscreen target (see refs). */}
      <div
        ref={playerBoxRef}
        tabIndex={-1}
        data-theme="dark"
        // container-type so captions can size by player width (2.5cqw ≈ YouTube's
        // 2.5%-of-player-width caption size), matching at any player scale.
        style={{ containerType: 'inline-size' }}
        className={instantFull
          ? `fixed inset-0 z-[70] h-dvh w-screen bg-black outline-none ${!chromeUp && playing ? 'cursor-none' : ''}`
          : `relative w-full bg-black outline-none aspect-video [&:fullscreen]:aspect-auto [&:fullscreen]:max-h-none ${
              isDesktopViewport ? 'shrink-0 max-h-[calc(100dvh-8rem)]' : effectivePinned ? 'shrink-0' : ''
            }`
        }
        // Drives our control bar (local playback) and, over the embed, when our
        // own overlays fade — see chromeAwake. onMouseMove is what keeps the
        // chrome up while you're using it; over the embed it only fires on our
        // own overlays, so there the keyboard does most of the waking.
        onMouseEnter={() => { setPointerOverPlayer(true); wakeChrome() }}
        // A move over the box also SETS "over the player", not just the activity
        // stamp: entering fullscreen by keyboard makes the player the whole
        // screen without the pointer ever crossing its edge, so mouseenter never
        // fires and it would otherwise be stuck reading "pointer is elsewhere".
        onMouseMove={() => { setPointerOverPlayer(true); wakeChrome() }}
        onMouseLeave={() => setPointerOverPlayer(false)}
      >
        {/* A finished download (or a direct-stream fallback for embed-disabled
            videos) plays in our native <video> player: no ads, no embed
            restrictions, and everything on this page (captions, history,
            shortcuts, balanced volume) drives it through the same PlayerApi. */}
        {useNativeVideo ? (
          <>
            <video
              ref={videoRef}
              src={nativeVideoSrc}
              muted={Boolean(streamAudioSrc)}
              onLoadedMetadata={onLocalReady}
              onCanPlay={() => {
                if (streamAudioSrc && tabShown && streamWantsPlayRef.current) {
                  const vid = videoRef.current
                  const aud = audioRef.current
                  if (vid && aud && vid.readyState >= 2 && aud.readyState >= 2) {
                    if (vid.paused) void vid.play().catch(() => {})
                    if (aud.paused) void aud.play().catch(() => {})
                  }
                }
              }}
              onClick={() => {
                const p = playerRef.current
                if (p) {
                  if (p.getPlayerState() === 1) p.pauseVideo()
                  else p.playVideo()
                  return
                }
                const el = videoRef.current
                if (!el) return
                if (el.paused) void el.play().catch(() => { /* autoplay policy */ })
                else el.pause()
              }}
              // Behind another tab, it waits to be seen (lib/tabShown). For split
              // video+audio streams, onLocalReady starts both together cleanly.
              autoPlay={tabShown && !streamAudioSrc}
              playsInline
              className="absolute inset-0 h-full w-full bg-black"
            />
            {streamAudioSrc && (
              <audio ref={audioRef} src={streamAudioSrc} preload="auto" onLoadedMetadata={onStreamAudioReady} />
            )}
            <LocalControls
              videoRef={videoRef}
              audioRef={streamAudioSrc ? audioRef : undefined}
              src={playLocal ? localSrc : undefined}
              embedKey={videoId}
              channelId={meta?.channel_id}
              storyboard={playStream ? storyboard : undefined}
              streamTracks={playStream ? streamInfo?.tracks : undefined}
              activeStreamTrackId={playStream ? streamTrackId : undefined}
              onSelectStreamTrack={playStream ? handleSelectStreamTrack : undefined}
              streamAudioTracks={playStream ? streamInfo?.audio_tracks : undefined}
              activeStreamAudioTrackId={playStream ? activeStreamAudioId : undefined}
              onSelectStreamAudioTrack={playStream ? handleSelectStreamAudioTrack : undefined}
              hovering={(pointerOverPlayer && !chromeIdle) || showCaptionMenu || showLoopMenu || showBookmarkMenu || showChapterMenu}
              onFullscreen={toggleFullscreen}
              onShown={setBarShown}
              nextControl={nextButton}
              leftControls={marksControls}
              rightControls={<>{captionControl}{danmakuControl}{panelControl}</>}
              extraControls={youtubeButton}
              bookmarks={marks.bookmarks}
              loop={marks.loop}
              others={marks.others}
              chapters={chapters}
            />
          </>
        ) : (
          // Empty until the source is chosen — see playLocal.
          sourceChosen && <div ref={hostRef} className="absolute inset-0" />
        )}

        {/* Move-to-wake over the embed. A cross-origin iframe keeps its own
            mouse events, so moving the pointer across the video tells us
            nothing — YouTube's controls come back and ours don't, which in
            fullscreen (where the pointer never leaves the player) left no way
            at all to bring the marks back.

            This sheet sits over the video for exactly as long as our chrome is
            down, catching that first movement; the moment it wakes anything,
            it unmounts and every pixel belongs to the embed again. So it can
            only ever swallow one gesture — and when that gesture is a click, we
            do what the click was going to do anyway: play/pause, through the
            same PlayerApi. (Only ONE case escapes: a double-click begun while
            the chrome was down toggles play instead of leaving fullscreen,
            because the second click lands after this is gone. `f` and Esc still
            do it.) */}
        {/* With our own bar the sheet can simply STAY: there are no YouTube
            controls left for it to swallow clicks meant for, so it sees every
            move and our fade times exactly like a player's. */}
        {!useNativeVideo && (EMBED_OWN_CONTROLS || !chromeUp) && (
          <div
            className="absolute inset-0 z-10"
            onMouseMove={wakeChrome}
            onClick={() => {
              wakeChrome()
              const p = playerRef.current
              if (!p) return
              if (p.getPlayerState() === 1) p.pauseVideo(); else p.playVideo()
            }}
            onDoubleClick={EMBED_OWN_CONTROLS ? toggleFullscreen : undefined}
          />
        )}


        {/* Caption + volume-HUD overlays (defined above). They stay inside the
            box, which is also the fullscreen target, so they show in fullscreen. */}
        {danmakuFlies && (
          <Danmaku
            key={videoId}
            player={playerRef}
            messages={chatFeed.state.status === 'done' ? chatFeed.state.messages : null}
            prefs={danmaku}
            // Beside the panel, not under it, the way the captions keep clear.
            style={panelOpen ? { [panelSide]: PANEL_WIDTH } : undefined}
          />
        )}
        {danmakuFlies && danmaku.phrases && chatFeed.state.status === 'done' && (
          <DanmakuPhrases
            // Not the 彈幕's key: two alike here and React mounts it again and again.
            key={`phrases:${videoId}`}
            player={playerRef}
            messages={chatFeed.state.messages}
            size={danmaku.size}
            style={panelOpen ? { [panelSide]: PANEL_WIDTH } : undefined}
          />
        )}
        {overlays}

        {/* Everything we draw over the EMBED — the caption button, open-on-YouTube,
            the bookmark / A–B rail on its progress bar. They fade together with
            YouTube's own controls, or they'd be left sitting alone over an
            otherwise clean video once the embed hides its chrome.

            We can't ask the iframe whether its controls are up, so this follows
            the rule our own control bar uses: shown while the pointer is on the
            player and moving, and whenever it isn't playing. Movement over the
            video is caught by the sheet above. An open caption menu pins them
            too — it would be absurd for the button to fade out from under the
            menu it opened. */}
        {!useNativeVideo && (EMBED_OWN_CONTROLS ? (
          /* Our bar, driven through PlayerApi. The marks go on ITS track, so
             there's no rail to lay over anyone else's, and no offset to measure.
             Nothing covers YouTube's chrome because there is none left: this
             branch only runs with the extension installed, and it has already
             stripped the title, avatar, centre play button and share row from
             inside the iframe. See extension/embed.css. */
          <LocalControls
            player={playerRef}
            embedKey={videoId}
            channelId={meta?.channel_id}
            storyboard={storyboard}
            embedHost={hostRef}
            hovering={chromeUp}
            onFullscreen={toggleFullscreen}
            onShown={setBarShown}
            nextControl={nextButton}
            leftControls={marksControls}
            rightControls={<>{captionControl}{danmakuControl}{panelControl}</>}
            extraControls={youtubeButton}
            bookmarks={marks.bookmarks}
            loop={marks.loop}
            others={marks.others}
            chapters={chapters}
          />
        ) : (
          <div
            className={`transition-opacity duration-200 ${
              chromeUp ? 'opacity-100' : 'pointer-events-none opacity-0'
            }`}
          >
            {captionControl}
            {panelControl}
            {marksControls}
            {youtubeButton}
            {/* Over the embed the progress bar lives inside the iframe, so the
                marks are laid over it — see EmbedMarkRail. */}
            <EmbedMarkRail
              bookmarks={marks.bookmarks}
              loop={marks.loop}
              others={marks.others}
              duration={meta?.duration_seconds ?? 0}
              onSeek={seekTo}
            />
          </div>
        ))}

        {/* Up next. Only once the video has actually ENDED, so it can never cover
            something still playing — which also means it lands on top of the
            related-video grid the embed puts up at the end, in place of a wall of
            other people's channels. Dismissing leaves the finished frame alone.
            With the panel over the video open, its shade takes the rest of the
            frame beside it rather than blacking the panel out at the one moment
            there's time to read it — but the card keeps to the middle of the
            whole frame, as the captions do, so opening the panel doesn't shove
            it aside. A pad on the far side balances the panel; on a player too
            small for that and the card's full width, the pad gives way and the
            card slides off the panel instead of shrinking. */}
        {ended && nextUp && !nextDismissed && (
          <div
            data-testid="up-next"
            // Sits above the click catcher and captions (z-10), but below the
            // side-panel edge trigger and VideoPanel (z-20) so hovering the
            // video's edge still opens the side panel at the end of a video.
            className="absolute inset-0 z-[15] flex items-center justify-center bg-black/85 px-4"
            style={panelOpen ? {
              [panelSide]: PANEL_WIDTH,
              [panelSide === 'left' ? 'paddingRight' : 'paddingLeft']:
                `clamp(1rem, calc(100% - ${PANEL_WIDTH} - 23rem), calc(${PANEL_WIDTH} + 1rem))`,
            } : undefined}
          >
            <div className="w-full max-w-[22rem] text-center">
              <p className="mb-3 text-xs font-medium uppercase tracking-wide text-shade-aa">
                {t('Next from {channel}', { channel: nextUp.channel_name || meta?.channel_name || t('this channel') })}
              </p>
              <button
                type="button"
                // Same event a card's plain-click sends, so the overlay swaps
                // video exactly as if you'd clicked this one in the feed.
                onClick={() => window.dispatchEvent(new CustomEvent<VideoItem>('app:watch', { detail: nextUp }))}
                className="block w-full overflow-hidden rounded-xl bg-shade-28 text-left ring-1 ring-white/10 transition-colors hover:bg-shade-3f"
              >
                <span className="relative block aspect-video w-full bg-black">
                  {nextUp.thumbnail_url && (
                    <img src={nextUp.thumbnail_url} alt="" className="h-full w-full object-cover" />
                  )}
                  {nextUp.duration_seconds > 0 && (
                    <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1 py-0.5 text-[11px] font-medium text-white">
                      {formatTime(nextUp.duration_seconds)}
                    </span>
                  )}
                </span>
                <span className="block px-3 py-2 text-sm font-medium leading-snug text-white line-clamp-2">
                  {nextUp.title}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setNextDismissed(true)}
                className="mt-3 text-xs text-shade-aa transition-colors hover:text-white"
              >
                {t('Dismiss')}
              </button>
            </div>
          </div>
        )}

        {streamFallback === 'loading' && !useNativeVideo && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/95 px-6 text-center">
            <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/20 border-t-white" aria-hidden />
            <p className="text-sm text-shade-aa">{t('Embedding disabled — loading direct stream…')}</p>
            <a
              href={onYouTube(youtubeUrl)}
              target="_blank"
              rel="noreferrer"
              className="text-xs text-white/60 hover:text-white transition-colors"
            >
              {t('Open on YouTube')}
            </a>
          </div>
        )}

        {(embedError || (missing && playerGen === 0)) && !useNativeVideo && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-black/95 px-6 text-center">
            <p className="text-sm text-shade-aa">
              {missing
                ? t('This video isn’t available. It may be private or deleted, or you may be offline.')
                : t('The uploader doesn’t let this video play outside YouTube.')}
            </p>
            <a
              href={onYouTube(youtubeUrl)}
              target="_blank"
              rel="noreferrer"
              className="rounded-full bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-500 transition-colors"
            >
              {t('Open on YouTube')}
            </a>
          </div>
        )}
      </div>

      {/* Desktop: slim header bar under the player (title, channel/stats, topic
          labels, and Save/Share/Download). Info description, Comments,
          Transcript, and Ask AI live exclusively in the video side panel.
          Mobile (< 768px): keeps the tabbed details section under the video. */}
      {isDesktopViewport ? (
        <div className="max-w-[1100px] px-4 py-4 md:px-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              {titleEl}
              {statsEl}
              {meta?.title_labels && meta.title_labels.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  {meta.title_labels.map((label) => (
                    <span
                      key={label}
                      className="inline-flex items-center rounded-full bg-shade-27 px-2.5 py-1 text-xs text-shade-dd"
                    >
                      {label}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {meta && (
              <div className="flex shrink-0 flex-col items-end gap-2">
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {likeDislikePill}
                  {desktopPanelActions.map(({ key, label, icon, active, disabled, onClick }) => (
                    <button
                      key={key}
                      onClick={onClick}
                      disabled={disabled}
                      aria-pressed={active}
                      aria-label={label}
                      title={label}
                      className={`flex h-9 items-center justify-center gap-2 rounded-full px-3.5 text-sm font-medium transition-colors disabled:cursor-default disabled:text-shade-aa disabled:hover:bg-shade-27 ${
                        active ? 'bg-white text-black' : 'bg-shade-27 text-white hover:bg-shade-3f'
                      }`}
                    >
                      {icon}
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <div className="relative" ref={saveRef}>
                    <button
                      ref={saveMenu.anchorRef}
                      onClick={() => setShowSavePanel((o) => !o)}
                      aria-label={saved ? t('Saved') : t('Save')}
                      title={saved ? t('Saved') : t('Save')}
                      className="flex h-9 items-center justify-center gap-2 rounded-full bg-shade-27 px-3.5 text-sm font-medium text-white transition-colors hover:bg-shade-3f"
                    >
                      <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill={saved ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z" />
                      </svg>
                      <span>{saved ? t('Saved') : t('Save')}</span>
                    </button>
                    {showSavePanel && inPortal(
                      <div
                        ref={saveMenu.menuRef}
                        style={saveMenu.menuStyle}
                        className={`${MENU_LAYER} flex flex-col overflow-y-auto overscroll-contain rounded-xl bg-shade-28 py-2 shadow-2xl ring-1 ring-white/10`}
                      >
                        <SaveToPlaylist video={meta} onBack={() => setShowSavePanel(false)} />
                      </div>,
                    )}
                  </div>
                  {videoActions.map(({ key, label, icon, active, disabled, onClick }) => (
                    <button
                      key={key}
                      onClick={onClick}
                      disabled={disabled}
                      aria-pressed={active}
                      aria-label={label}
                      title={label}
                      className={`flex h-9 items-center justify-center gap-2 rounded-full px-3.5 text-sm font-medium transition-colors disabled:cursor-default disabled:text-shade-aa disabled:hover:bg-shade-27 ${
                        active ? 'bg-white text-black' : 'bg-shade-27 text-white hover:bg-shade-3f'
                      }`}
                    >
                      {icon}
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
      /* Details. While pinned this is the only scroll region (min-h-0 lets it
          shrink inside the flex column); the title, meta row, and description all
          scroll together. Unpinned, it's plain flow and the page scrolls.

          fillsPane flips that for an open transcript on a wide screen: the pane
          stops scrolling as a whole and becomes a fixed-height column, so the
          transcript can run its full height beside the description instead of
          being a short box in the middle of a long scroll. */
      <div className={effectivePinned ? `min-h-0 flex-1 overflow-y-auto${fillsPane ? ' lg:overflow-hidden' : ''}` : ''}>

      {/* Metadata — padded + width-limited for readability under the full player.
          With the transcript open this is the two-column split: everything about
          the video on the left, the transcript as its own panel on the right. */}
      <div className={`px-4 py-4 md:px-6 ${twoCol ? 'lg:flex lg:max-w-none lg:gap-4' : 'max-w-[1100px]'} ${fillsPane ? 'lg:h-full lg:min-h-0' : ''}`}>

      {/* Left panel: title, stats, actions, description — scrolls on its own once
          the pane is a fixed-height row. The readability cap lives here rather
          than on the row, so the transcript gets its own width beside it instead
          of the two sharing one 1100px budget. */}
      <div ref={detailsRef} className={`@container ${twoCol ? 'lg:min-w-0 lg:grow lg:basis-[650px] lg:max-w-[1100px]' : ''} ${fillsPane ? 'lg:overflow-y-auto' : ''}`}>
        {/* The header: the title, which heads every tab — the comments are
            still about something you can see the name of — and on Info the
            channel and stats, flowing around the pinned stack at its right.
            The stack itself can't be floated: it's sticky, a direct child of
            this column so it travels the column's length. So two invisible
            floats stand in for its two rows, each as wide as its row, and the
            text wraps them the way it would the real thing — the title's first
            line beside the switch, the lines beside the shorter actions row
            wider, and full width below. flow-root holds the floats, so nothing
            after the header starts underneath the stack. */}
        {pinnedStack}
        <div className="flow-root">
          {floatBox.w1 > 0 && (
            <div aria-hidden className="float-right clear-right" style={{ width: floatBox.w1 + 12, height: floatBox.h1 }} />
          )}
          {floatBox.h2 > 0 && (
            <div aria-hidden className="float-right clear-right" style={{ width: floatBox.w2 + 12, height: floatBox.h2 }} />
          )}
          {titleEl}
          {statsEl}
        </div>

        {/* Hidden rather than unmounted, so a trip to the comments and back
            keeps the description where it was. */}
        <div hidden={activeTab !== 'info'}>
        {/* This video's topics — the channel-page labels derived from its title. */}
        {meta?.title_labels && meta.title_labels.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {meta.title_labels.map((label) => (
              <span
                key={label}
                className="inline-flex items-center rounded-full bg-shade-27 px-2.5 py-1 text-xs text-shade-dd"
              >
                {label}
              </span>
            ))}
          </div>
        )}

        {/* No own scroll here: the left panel (or the details wrapper) owns it, so
            the description flows at full height and scrolls with the rest. */}
        {(shownInfoDescription || infoTranslateButton) && (
          <div className="mt-4 rounded-xl bg-shade-1a p-4">
            {infoTranslateButton && (
              <div className={shownInfoDescription ? 'mb-2.5' : ''}>{infoTranslateButton}</div>
            )}
            {shownInfoDescription && (
              <div className="whitespace-pre-wrap text-sm leading-relaxed text-shade-cc [overflow-wrap:anywhere]">
                {linkedInfoDescription}
              </div>
            )}
          </div>
        )}

        </div>

        {/* In the LEFT column, so an open transcript is still the only thing
            that changes this pane's shape. Mounted throughout, so switching
            back to it reads what was already fetched; see Comments.tsx. */}
        <div className="mt-3" hidden={activeTab !== 'comments'}>
        <Comments
          videoId={videoId}
          feed={commentsFeed}
          open={activeTab === 'comments'}
          sort={commentSort}
          onSeek={seekTo}
          onChannelClick={onChannelClick}
        />
        </div>

        {tabbedPanel && <div className="mt-3">{panelBody}</div>}

        {/* Pinned to the bottom of whatever is scrolling this column, at its
            right edge. A zero-height sticky row, so it takes no room in the
            flow; the buttons hang up out of it. Sync to video joins back to top
            here when the transcript is a tab and runs the column's length. */}
        {(showToTop || syncOffered) && (
          <div className="pointer-events-none sticky bottom-4 flex h-0 justify-end gap-2">
            {syncOffered && (
              <button
                onClick={() => { setFollowing(true); centerActiveRow() }}
                aria-label={t('Sync to video')}
                title={t('Sync to video')}
                className={`-translate-y-full ${FLOAT_BUTTON}`}
              >
                <SyncIcon />
              </button>
            )}
            {showToTop && (
              <button
                onClick={scrollDetailsToTop}
                aria-label={t('Back to top')}
                title={t('Back to top')}
                className={`-translate-y-full ${FLOAT_BUTTON}`}
              >
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5M5 12l7-7 7 7" />
                </svg>
              </button>
            )}
          </div>
        )}
        </div>

        {/* Right panel: the caption track as readable prose, or Ask AI. A
            chat's width, not a share of the screen: lines of a transcript and
            a conversation both read best narrow, and the details keep the
            rest. Opened, switched and closed from their buttons in the pinned
            actions, which is all the header it needs. Below lg they're tabs of
            the switch instead, and open in the column above. */}
        {twoCol && !tabbedPanel && (
          <div className={`mt-4 lg:mt-0 lg:w-[28rem] lg:shrink-0 ${fillsPane ? 'lg:flex lg:min-h-0 lg:flex-col' : ''}`}>
            {panelBody}
          </div>
        )}
        </div>
      </div>
      )}
    </div>
  )
}
