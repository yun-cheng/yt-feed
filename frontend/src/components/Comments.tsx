/**
 * The comment section — the watch page's Comments tab, beside Info, and the
 * same comments on the Comments tab of the panel over the player (VideoPanel).
 *
 * Everything here is shaped by one rule: nothing is fetched until you ask for
 * it. There is no prefetch on hover, no warm-up while the video plays, and no
 * remembered "open" state carried to the next video — that last one is the
 * subtle way this feature would break its own rule, since a remembered
 * preference would quietly fetch on every video you opened afterwards.
 *
 * The cost is why. Comments come from yt-dlp walking YouTube's own pages (no
 * Data API, no quota, see `_extract_comments` in the backend), which takes a
 * couple of seconds — affordable when you asked for it, wasteful otherwise.
 *
 * Replies are a second WALK, but not a second ask. YouTube hands them over one
 * thread at a time, so they cost a request per thread and several times the
 * wait (see `COMMENT_PARENTS` in the backend) — too long to hold the comments
 * back for, and not something to make anyone press a button for either. They
 * run behind the comments and fold in when they land.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import { formatCount, linkify } from '../lib/richText'
import { looksWrittenIn, t, tc, tn, translateTarget } from '../lib/i18n'

export type Comment = {
  id: string
  text: string
  author: string
  author_id: string
  author_thumbnail: string
  author_is_uploader: boolean
  author_is_verified: boolean
  is_pinned: boolean
  hearted: boolean
  like_count: number
  timestamp: number | null
  time_text: string
  replies: Comment[]
}

type Payload = {
  disabled: boolean
  fetched: number
  capped: boolean
  has_replies: boolean
  threads: Comment[]
}

export type Sort = 'top' | 'new'

/* Long comments are usually long because someone pasted a chapter list, and a
 * wall of those between two short remarks makes the thread unreadable. Clamped
 * to this many lines with a "Read more" underneath. */
const CLAMP_LINES = 4

/* A comment in another language offers to translate itself — into the app's
 * language, or the one Settings → Language names for comments — the way
 * YouTube's own comments do. Asked for per comment, on the press: most of a
 * section is never read, and translating it up front would pay for all of it.
 * The press toggles: once translated, it switches back and forth without
 * asking again. */
type Translation = { status: 'loading' } | { status: 'error' } | { status: 'done'; text: string }

type TranslationCtx = {
  byId: Record<string, Translation>
  shown: Record<string, boolean>
  toggleOne: (id: string, text: string) => void
}

function collectReplies(list: Comment[], out: Comment[] = []): Comment[] {
  for (const c of list) {
    out.push(c)
    if (c.replies.length) collectReplies(c.replies, out)
  }
  return out
}

function collectVisibleComments(threads: Comment[], openThreads: Record<string, boolean>): Comment[] {
  const out: Comment[] = []
  for (const c of threads) {
    out.push(c)
    if (openThreads[c.id] && c.replies.length) collectReplies(c.replies, out)
  }
  return out
}

const CLIENT_BATCH_SIZE = 40

function CommentBody({
  commentId, text, onSeek, compact, translations,
}: {
  commentId: string
  text: string
  onSeek: (s: number) => void
  compact: boolean
  translations: TranslationCtx
}) {
  const [open, setOpen] = useState(false)
  const lang = translateTarget()
  const offerTranslate = !looksWrittenIn(text, lang)
  const translation = translations.byId[commentId] ?? null
  const showTranslated = Boolean(translations.shown[commentId])

  const shown = showTranslated && translation?.status === 'done' ? translation.text : text
  // A cheap proxy for "will this clamp": measuring the real thing needs a
  // layout pass per comment, and being wrong here costs a "Read more" that
  // reveals nothing rather than anything broken.
  const long = text.length > 300 || text.split('\n').length > CLAMP_LINES

  return (
    <>
      <div
        className={`whitespace-pre-wrap ${compact ? 'text-(length:--panel-body) leading-snug' : 'text-sm leading-relaxed'} text-shade-f1 [overflow-wrap:anywhere]${
          long && !open ? ' line-clamp-4' : ''
        }`}
      >
        {linkify(shown, onSeek)}
      </div>
      {(long || offerTranslate) && (
        <div className="mt-0.5 flex items-center gap-3 text-xs font-medium">
          {long && (
            <button
              onClick={() => setOpen((v) => !v)}
              className="text-shade-aa hover:text-white"
            >
              {open ? t('Show less') : t('Read more')}
            </button>
          )}
          {offerTranslate && (
            <button
              onClick={() => translations.toggleOne(commentId, text)}
              disabled={translation?.status === 'loading'}
              className="text-shade-aa hover:text-white disabled:cursor-default disabled:hover:text-shade-aa"
            >
              {translation?.status === 'loading' ? t('Translating…')
                : translation?.status === 'error' ? t('Couldn\'t translate — try again')
                : showTranslated ? t('Show original')
                : t('Translate')}
            </button>
          )}
        </div>
      )}
    </>
  )
}

/** How many replies hang off a comment, at any depth. */
function replyCount(comment: Comment): number {
  return comment.replies.reduce((n, r) => n + 1 + replyCount(r), 0)
}

/* Replies chain — A answers B answers C — and each level is drawn one step in,
 * with a rule down the left to show what answers what. Past this depth the
 * indent stops and only the rule continues: a long argument would otherwise
 * walk itself off the right-hand side and end up a column two words wide. */
const MAX_INDENT = 3

function Thread({
  comment, depth, onSeek, onChannelClick, compact, translations, openReplies = false, onToggleReplies,
}: {
  comment: Comment
  depth: number
  compact: boolean
  onSeek: (s: number) => void
  onChannelClick?: (id: string) => void
  translations: TranslationCtx
  openReplies?: boolean
  onToggleReplies?: (comment: Comment) => void
}) {
  const avatar = compact ? (depth ? 'h-5 w-5' : 'h-6 w-6') : depth ? 'h-6 w-6' : 'h-9 w-9'
  /* One toggle governs a whole thread, and it counts every reply under it
   * rather than only the direct ones — which is what "12 replies" means to
   * someone deciding whether to open it. Below the top level there is no
   * toggle: the thread is already open, so its shape is simply shown. */
  const replies = comment.replies
  const total = depth ? 0 : replyCount(comment)
  const shown = depth ? replies : openReplies ? replies : []

  return (
    <div>
      <div className={`flex ${compact ? 'gap-2' : 'gap-3'}`}>
      {comment.author_thumbnail ? (
        <img
          src={comment.author_thumbnail}
          alt=""
          loading="lazy"
          onClick={() => comment.author_id && onChannelClick?.(comment.author_id)}
          className={`${avatar} shrink-0 rounded-full ${onChannelClick && comment.author_id ? 'cursor-pointer' : ''}`}
        />
      ) : (
        <div className={`${avatar} shrink-0 rounded-full bg-shade-33`} />
      )}
      <div className="min-w-0 flex-1">
        {comment.is_pinned && (
          <div className="mb-0.5 flex items-center gap-1 text-xs text-shade-aa">
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor">
              <path d="M16 3v2l1 1v4l3 3v2h-6v6l-1 1-1-1v-6H6v-2l3-3V6l1-1V3z" />
            </svg>
            {t('Pinned by creator')}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <button
            onClick={() => comment.author_id && onChannelClick?.(comment.author_id)}
            disabled={!comment.author_id || !onChannelClick}
            className={`text-xs font-medium ${
              comment.author_is_uploader
                ? 'rounded-full bg-shade-33 px-2 py-0.5 text-white'
                : 'text-shade-f1 hover:text-shade-aa disabled:hover:text-shade-f1'
            }`}
          >
            {comment.author}
          </button>
          {comment.author_is_verified && (
            <svg className="h-3.5 w-3.5 text-shade-aa" viewBox="0 0 24 24" fill="currentColor" aria-label={t('Verified')}>
              <path d="M12 2l2.2 2.3 3.2-.4.5 3.2L20.8 9 19 12l1.8 3-2.9 1.9-.5 3.2-3.2-.4L12 22l-2.2-2.3-3.2.4-.5-3.2L3.2 15 5 12 3.2 9l2.9-1.9.5-3.2 3.2.4z" />
              <path d="M10.6 15.4l-2.9-2.9 1.1-1.1 1.8 1.8 4-4 1.1 1.1z" className="fill-shade-0f" />
            </svg>
          )}
          <span className="text-xs text-shade-aa">{comment.time_text}</span>
        </div>

        <div className="mt-1">
          <CommentBody commentId={comment.id} text={comment.text} onSeek={onSeek} compact={compact} translations={translations} />
        </div>

        <div className="mt-1.5 flex items-center gap-3 text-xs text-shade-aa">
          {comment.like_count > 0 && (
            <span className="flex items-center gap-1">
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M7 10v10H4V10zm3 0l3.5-7a2 2 0 013.8 1.2L16.5 9H20a2 2 0 012 2.3l-1.2 7A2 2 0 0118.8 20H10z" />
              </svg>
              {formatCount(comment.like_count)}
            </span>
          )}
          {comment.hearted && (
            <span title={t('Hearted by creator')} className="text-tint-ff4e45">
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 21s-7-4.5-9-9a5 5 0 019-3 5 5 0 019 3c-2 4.5-9 9-9 9z" />
              </svg>
            </span>
          )}
          {total > 0 && (
            <button
              onClick={() => onToggleReplies?.(comment)}
              className="font-medium text-tint-3ea6ff hover:text-tint-6cbcff"
            >
              {openReplies ? tn(total, 'Hide reply', 'Hide replies') : tn(total, '{n} reply', '{n} replies')}
            </button>
          )}
        </div>
      </div>
      </div>

      {/* The rule down the left is what makes a chain readable — it says which
          comment a reply answers, once the indent has stopped growing. */}
      {shown.length > 0 && (
        <div
          className={`${compact ? 'mt-2 space-y-2' : 'mt-3 space-y-3'} border-l border-shade-3f ${
            depth < MAX_INDENT ? (compact ? 'ml-2.5 pl-2.5' : 'ml-4 pl-4') : 'pl-2'
          }`}
        >
          {shown.map((r) => (
            <Thread key={r.id} comment={r} depth={depth + 1} onSeek={onSeek} onChannelClick={onChannelClick} compact={compact} translations={translations} />
          ))}
        </div>
      )}
    </div>
  )
}

export type CommentsFeed = {
  data: Payload | null
  loading: boolean
  failed: boolean
  /** The replies walk, running behind the comments already on screen. */
  deepening: boolean
  /** Ask again after a failure — the one fetch a press makes happen. */
  retry: () => void
}

/* Background prefetch delay after the rest of the watch page has settled. */
const PREFETCH_DELAY_MS = 1500

/**
 * What was fetched for one video, shared by everything that shows it — the
 * Comments tab and the panel over the video. One owner, so opening the second
 * after the first reads what's already here rather than walking YouTube again.
 *
 * `wanted` is the explicit ask (true while either Comments view is showing):
 * fetches top-level comments and then deepens with replies.
 * `prefetch` lets the watch page quietly warm the fast top-40 pass once the
 * rest of the page has finished loading, deferring the slower replies walk
 * until the user actually opens the Comments tab.
 */
export function useComments(
  videoId: string,
  sort: Sort,
  wanted: boolean,
  prefetch = false,
): CommentsFeed {
  const [data, setData] = useState<Payload | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  // The replies walk, running behind the comments already on screen.
  const [deepening, setDeepening] = useState(false)
  // Which request is current. The two walks and a sort change can all be in
  // flight at once, and they finish out of order — the deep one takes six times
  // as long as the shallow one it followed.
  const turn = useRef(0)
  const wantedRef = useRef(wanted)
  wantedRef.current = wanted
  const loadingRef = useRef(false)
  const prefetchedRef = useRef(false)

  // A new video starts empty. The watch page puts it back on Info, too.
  useEffect(() => {
    turn.current += 1
    loadingRef.current = false
    prefetchedRef.current = false
    setData(null)
    setLoading(false)
    setFailed(false)
    setDeepening(false)
  }, [videoId])

  const deepen = useCallback(async (nextSort: Sort, mine: number) => {
    setDeepening(true)
    try {
      const deep = await apiFetch(
        `/api/feed/comments/${videoId}?sort=${nextSort}&replies=1`,
        { quiet: true },
      )
      if (!deep.ok) throw new Error(String(deep.status))
      const body2: Payload = await deep.json()
      // Replacing the list is safe mid-read: same sort, same order, and each
      // comment keeps its identity by id — so nothing jumps under the cursor,
      // the threads just gain their reply counts.
      if (turn.current === mine) setData(body2)
    } catch {
      // The comments are on screen and readable. A failed replies walk is
      // worth nothing said about it: there was no promise of replies to break.
    } finally {
      if (turn.current === mine) setDeepening(false)
    }
  }, [videoId])

  /**
   * Fetch the comments, then quietly fetch them again with their replies when
   * `wanted` is true (or becomes true before the shallow walk finishes).
   */
  const load = useCallback(async (nextSort: Sort, replies: boolean, background = false) => {
    const mine = ++turn.current
    loadingRef.current = true
    setLoading(true)
    if (!background) setFailed(false)
    setDeepening(false)
    try {
      const res = await apiFetch(
        `/api/feed/comments/${videoId}?sort=${nextSort}${replies ? '&replies=1' : ''}`,
        { quiet: true },
      )
      if (!res.ok) throw new Error(String(res.status))
      const body: Payload = await res.json()
      if (turn.current !== mine) return
      loadingRef.current = false
      setData(body)
      setLoading(false)
      if (replies || body.has_replies || !body.threads.length) return
      // Only deepen with replies when the user is actually looking at Comments.
      if (!wantedRef.current) return
      await deepen(nextSort, mine)
    } catch {
      if (turn.current !== mine) return
      loadingRef.current = false
      setLoading(false)
      // Background prefetch errors stay silent so opening Comments retries cleanly.
      if (!background || wantedRef.current) setFailed(true)
    }
  }, [videoId, deepen])

  // Quietly prefetch the fast top-40 pass once the rest of the watch page has
  // loaded, without starting the slower replies walk until Comments is opened.
  useEffect(() => {
    if (!prefetch || wanted || data || loadingRef.current || prefetchedRef.current) return
    const timer = window.setTimeout(() => {
      if (wantedRef.current || loadingRef.current || prefetchedRef.current) return
      prefetchedRef.current = true
      void load(sort, false, true)
    }, PREFETCH_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [prefetch, videoId, sort, wanted, data, load])

  // On opening Comments: if nothing is loaded yet, fetch; if shallow prefetch
  // already landed without replies, immediately start the replies walk.
  const wasWanted = useRef(false)
  useEffect(() => {
    const opening = wanted && !wasWanted.current
    wasWanted.current = wanted
    if (!opening) return
    if (!data && !loadingRef.current) {
      void load(sort, false, false)
    } else if (data && !data.has_replies && data.threads.length > 0 && !deepening) {
      void deepen(sort, turn.current)
    }
  }, [wanted])  // eslint-disable-line react-hooks/exhaustive-deps

  // A new sort re-reads what's on screen — and only that: before anything has
  // been fetched it is just the order the first fetch will use. It keeps
  // whatever depth is already there: having waited once for replies, switching
  // to Newest shouldn't silently throw them away.
  const fetchedSort = useRef(sort)
  useEffect(() => {
    if (sort === fetchedSort.current) return
    fetchedSort.current = sort
    if (data || loadingRef.current) void load(sort, !!data?.has_replies, !wantedRef.current)
  }, [sort])  // eslint-disable-line react-hooks/exhaustive-deps

  const retry = useCallback(() => { void load(sort, false, false) }, [load, sort])
  return useMemo(() => ({ data, loading, failed, deepening, retry }), [data, loading, failed, deepening, retry])
}

type ListProps = {
  videoId: string
  feed: CommentsFeed
  sort: Sort
  onSortChange?: (sort: Sort) => void
  onSeek: (seconds: number) => void
  onChannelClick?: (channelId: string) => void
  /** Smaller type and avatars, for the panel over the video. */
  compact?: boolean
}

/** The comments themselves, with whatever the fetch has to say instead. Also
 * what the panel over the video shows on its Comments tab, `compact`. */
export const CommentList = memo(function CommentList({ videoId, feed, sort, onSortChange, onSeek, onChannelClick, compact = false }: ListProps) {
  const { data, loading, failed, deepening } = feed
  const threads = data?.threads ?? []
  const note = compact ? 'py-3 text-xs' : 'py-4 text-sm'
  const lang = translateTarget()

  const [byId, setById] = useState<Record<string, Translation>>({})
  const [shownMap, setShownMap] = useState<Record<string, boolean>>({})
  const [openThreads, setOpenThreads] = useState<Record<string, boolean>>({})
  const [translateAllOn, setTranslateAllOn] = useState(false)
  const [batchState, setBatchState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [showSortMenu, setShowSortMenu] = useState(false)
  const sortMenuRef = useRef<HTMLDivElement>(null)
  const byIdRef = useRef(byId)
  byIdRef.current = byId
  const batchTurnRef = useRef(0)

  useEffect(() => {
    if (!showSortMenu) return
    const onDown = (e: MouseEvent) => {
      if (!sortMenuRef.current?.contains(e.target as Node)) setShowSortMenu(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowSortMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [showSortMenu])

  useEffect(() => {
    batchTurnRef.current += 1
    setById({})
    setShownMap({})
    setOpenThreads({})
    setTranslateAllOn(false)
    setShowSortMenu(false)
    setBatchState('idle')
  }, [videoId])

  const toggleOne = useCallback(async (id: string, text: string) => {
    const existing = byIdRef.current[id]
    if (existing?.status === 'done') {
      setShownMap((m) => ({ ...m, [id]: !m[id] }))
      return
    }
    if (existing?.status === 'loading') return
    setById((m) => ({ ...m, [id]: { status: 'loading' } }))
    try {
      const res = await apiFetch('/api/feed/comments-translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, target: lang, video_id: videoId }),
        // Said under the comment, where it was asked for, rather than as a toast.
        quiet: true,
      })
      if (!res.ok) throw new Error()
      const d = await res.json()
      setById((m) => ({ ...m, [id]: { status: 'done', text: String(d.text ?? '') } }))
      setShownMap((m) => ({ ...m, [id]: true }))
    } catch {
      setById((m) => ({ ...m, [id]: { status: 'error' } }))
    }
  }, [lang, videoId])

  const translateItems = useCallback(async (targets: Comment[], updateBatchStatus: boolean) => {
    const missing = targets.filter((c) => {
      const st = byIdRef.current[c.id]?.status
      return st !== 'done' && st !== 'loading'
    })
    // Show any already-translated targets right away.
    setShownMap((m) => {
      const copy = { ...m }
      for (const c of targets) {
        if (byIdRef.current[c.id]?.status === 'done') copy[c.id] = true
      }
      return copy
    })
    if (missing.length === 0) return

    const mine = updateBatchStatus ? ++batchTurnRef.current : batchTurnRef.current
    if (updateBatchStatus) setBatchState('loading')
    setById((m) => {
      const copy = { ...m }
      for (const c of missing) copy[c.id] = { status: 'loading' }
      return copy
    })

    let anyFailed = false
    for (let i = 0; i < missing.length; i += CLIENT_BATCH_SIZE) {
      if (batchTurnRef.current !== mine) return
      const slice = missing.slice(i, i + CLIENT_BATCH_SIZE)
      try {
        const res = await apiFetch('/api/feed/comments-translate-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: slice.map((c) => ({ id: c.id, text: c.text })),
            target: lang,
            video_id: videoId,
            kind: 'comments',
          }),
          quiet: true,
        })
        if (batchTurnRef.current !== mine) return
        if (!res.ok) throw new Error()
        const d = await res.json()
        const got: Record<string, string> = d?.translations && typeof d.translations === 'object' ? d.translations : {}
        setById((m) => {
          const copy = { ...m }
          for (const c of slice) {
            if (typeof got[c.id] === 'string' && got[c.id].trim()) {
              copy[c.id] = { status: 'done', text: got[c.id] }
            } else {
              copy[c.id] = { status: 'error' }
              anyFailed = true
            }
          }
          return copy
        })
        setShownMap((m) => {
          const copy = { ...m }
          for (const c of slice) {
            if (typeof got[c.id] === 'string' && got[c.id].trim()) copy[c.id] = true
          }
          return copy
        })
      } catch {
        if (batchTurnRef.current !== mine) return
        anyFailed = true
        setById((m) => {
          const copy = { ...m }
          for (const c of slice) {
            if (copy[c.id]?.status === 'loading') copy[c.id] = { status: 'error' }
          }
          return copy
        })
      }
    }
    if (updateBatchStatus && batchTurnRef.current === mine) {
      setBatchState(anyFailed ? 'error' : 'idle')
    }
  }, [lang, videoId])

  const visibleComments = threads.length > 0 ? collectVisibleComments(threads, openThreads) : []
  const translatable = visibleComments.filter((c) => !looksWrittenIn(c.text, lang))
  const allTranslated = translatable.length > 0 && translatable.every((c) => byId[c.id]?.status === 'done')
  const allShowingTranslated = allTranslated && translatable.every((c) => Boolean(shownMap[c.id]))

  const toggleTranslateAll = async () => {
    if (batchState === 'loading' || translatable.length === 0) return
    if (allTranslated && allShowingTranslated) {
      setTranslateAllOn(false)
      setShownMap((m) => {
        const copy = { ...m }
        for (const c of translatable) copy[c.id] = false
        return copy
      })
      return
    }
    setTranslateAllOn(true)
    if (allTranslated) {
      setShownMap((m) => {
        const copy = { ...m }
        for (const c of translatable) copy[c.id] = true
        return copy
      })
      return
    }
    await translateItems(translatable, true)
  }

  const toggleReplies = (thread: Comment) => {
    const opening = !openThreads[thread.id]
    setOpenThreads((m) => ({ ...m, [thread.id]: opening }))
    if (opening && translateAllOn && thread.replies.length > 0) {
      const replyTargets = collectReplies(thread.replies).filter((c) => !looksWrittenIn(c.text, lang))
      if (replyTargets.length > 0) void translateItems(replyTargets, false)
    }
  }

  const translations: TranslationCtx = { byId, shown: shownMap, toggleOne }

  const showTranslateAll = !loading && !failed && threads.length > 0 && translatable.length > 0
  const showSortControl = Boolean(onSortChange) && !data?.disabled
  const showToolbar = showSortControl || showTranslateAll || (!loading && !failed && threads.length > 0 && deepening)

  return (
    <div>
      {showToolbar && (
        <div className={`${compact ? 'mb-2' : 'mb-3'} flex flex-wrap items-center justify-between gap-2 px-3`}>
          <div className="flex flex-wrap items-center gap-1.5">
            {showSortControl && onSortChange && (
              <div className="relative inline-block" ref={sortMenuRef}>
                <button
                  type="button"
                  onClick={() => setShowSortMenu((o) => !o)}
                  aria-label={t('Sort comments')}
                  aria-haspopup="menu"
                  aria-expanded={showSortMenu}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-shade-dd transition-colors hover:bg-white/20 hover:text-white"
                >
                  <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                    <path strokeLinecap="round" d="M4 7h16M4 12h10M4 17h6" />
                  </svg>
                  <span>{sort === 'top' ? t('Top') : tc('sort', 'Newest')}</span>
                  <svg className="h-3 w-3 shrink-0 text-shade-aa" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                {showSortMenu && (
                  <div role="menu" className="absolute left-0 top-full z-40 mt-1.5 min-w-[8rem] rounded-xl bg-shade-28 py-1.5 shadow-2xl ring-1 ring-white/10">
                    {([['top', t('Top')], ['new', tc('sort', 'Newest')]] as const).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={sort === key}
                        onClick={() => { onSortChange(key); setShowSortMenu(false) }}
                        className={`flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-white/10 ${sort === key ? 'text-white' : 'text-shade-cc'}`}
                      >
                        <span className="w-3 text-tint-3ea6ff">{sort === key ? '✓' : ''}</span>
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {showTranslateAll && (
              <button
                type="button"
                onClick={() => void toggleTranslateAll()}
                disabled={batchState === 'loading'}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-shade-dd transition-colors hover:bg-white/20 hover:text-white disabled:cursor-default disabled:opacity-60"
              >
                <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129" />
                </svg>
                {batchState === 'loading'
                  ? t('Translating…')
                  : batchState === 'error'
                    ? t('Couldn\'t translate all — try again')
                    : allShowingTranslated
                      ? t('Show all original')
                      : t('Translate all')}
              </button>
            )}
          </div>
          {/* Not a button. The replies are already on their way; this
              only explains why reply counts appear a few seconds after the
              comments they belong to. */}
          {!loading && !failed && threads.length > 0 && deepening && (
            <p className="text-xs text-shade-99">{t('loading replies…')}</p>
          )}
        </div>
      )}

      {loading && (
        <div className={`px-3 ${compact ? 'py-3 text-xs' : 'py-6 text-sm'} text-shade-aa`}>{t('Reading the comments…')}</div>
      )}

      {!loading && failed && (
        <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-3 ${note} text-shade-aa`}>
          {t('Couldn\'t load the comments.')}
          <button onClick={feed.retry} className="font-medium text-tint-3ea6ff hover:text-tint-6cbcff">
            {t('Try again')}
          </button>
        </div>
      )}

      {!loading && !failed && data?.disabled && (
        <div className={`px-3 ${note} text-shade-aa`}>{t('Comments are turned off for this video.')}</div>
      )}

      {!loading && !failed && data && !data.disabled && threads.length === 0 && (
        <div className={`px-3 ${note} text-shade-aa`}>{t('No comments yet.')}</div>
      )}

      {!loading && !failed && threads.length > 0 && (
        <>
          <div className={`${compact ? 'space-y-3' : 'space-y-5'} px-3`}>
            {threads.map((c) => (
              <Thread
                key={c.id}
                comment={c}
                depth={0}
                onSeek={onSeek}
                onChannelClick={onChannelClick}
                compact={compact}
                translations={translations}
                openReplies={Boolean(openThreads[c.id])}
                onToggleReplies={toggleReplies}
              />
            ))}
          </div>

          {data?.capped && (
            <p className={`${compact ? 'mt-3' : 'mt-5'} px-3 text-xs text-shade-99`}>
              {sort === 'top' ? t('The top {n} — the app doesn\'t page through the rest.', { n: threads.length }) : t('The newest {n} — the app doesn\'t page through the rest.', { n: threads.length })}
            </p>
          )}
        </>
      )}
    </div>
  )
})

type Props = ListProps & {
  /** Whether the tab is showing. The fetch is `useComments`'s; this only draws. */
  open: boolean
}

/** The Comments tab. Closed, it renders nothing; what was fetched lives in the
 * feed, so it's still there when the tab comes back. */
const Comments = memo(function Comments({ open, ...list }: Props) {
  if (!open) return null
  return <CommentList {...list} />
})

export default Comments
