/**
 * Ask — a conversation about the video you're watching.
 *
 * The answers are grounded in the video's own transcript (see backend
 * `routers/ask.py`), which is what makes this different from asking a chatbot
 * about the subject: it can say "that isn't in this video", and it cites the
 * moment it read. Answers are Markdown — a summary of a long video is a list of
 * sections, and a wall of prose is the wrong shape for one — rendered by
 * `lib/markdown`, whose leaves go through the same `linkify` the description and
 * comments use. So a citation inside a bullet is still a button that seeks the
 * player: one behaviour for every timestamp on the page.
 *
 * Lives in the right-hand panel beside the transcript, one tab each, and on the
 * Ask AI tab of the panel over the video (`inPanel`). Mounted only while a tab
 * showing it is open, which is what keeps it free until asked for — the same
 * bargain Comments.tsx makes. The thread is the server's, so either place reads
 * the same conversation when it opens.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { apiFetch } from '../lib/api'
import { renderMarkdown } from '../lib/markdown'
import { formatTime, timeAgo } from '../lib/time'
import { getLang, t } from '../lib/i18n'

type Msg = { role: 'user' | 'assistant'; content: string }
type ThreadSummary = { id: string; title: string; count: number; updated_at?: string | null }

type Props = {
  videoId: string
  /** Where the player is — sent with each question so a video too long to fit
   *  in one prompt is read around the part being watched. Pass `getCurrentTime`
   *  from playback-polling parents so AskPanel does not re-render on every tick. */
  currentTime?: number
  getCurrentTime?: () => number
  onSeek: (seconds: number) => void
  /** Whether the panel is filling a fixed-height pane (pinned + wide), in which
   *  case the thread scrolls inside it instead of the page growing. */
  fillsPane: boolean
  /** On the panel over the video: fill its column, on its backdrop rather
   *  than a card of its own, with the question box at the foot. */
  inPanel?: boolean
  /** Whether the video has a caption track (transcript summaries need one;
   *  comment summaries work on any video with comments). */
  hasCaptions?: boolean
  /** Automatically send "Short summary" once when opened on an empty thread. */
  autoShortSummary?: boolean
}

/**
 * What a fresh panel offers, so the first press needs no typing.
 *
 * Named for **how much comes back**, because that is the only way they differ
 * and the only thing worth choosing between. It's also what decides the wait —
 * the whole cost of an answer is how much of it there is to write — but the wait
 * is a consequence, not the choice, so the labels don't mention it.
 *
 * The label is short; the question sent is explicit, because length is the
 * question's to set (see the prompt in `routers/ask.py`) and a request that
 * doesn't say how much it wants gets whatever the model felt like.
 */
// The two shapes of "summarise this". `Long summary` is also what the cards'
// background summariser asks (backend/app/routers/summaries.py) — the wording
// is kept identical there so the same request produces the same answer whether
// you started it from here or from a card.
const OPENERS: { label: string; ask: string; kind: 'short' | 'long' }[] = [
  { label: 'Short summary', ask: 'Summarise this video in about three sentences.', kind: 'short' },
  {
    label: 'Long summary',
    ask: 'Summarise this video in full: walk through it in order and account for '
      + 'every section and every item it covers, naming each one.',
    kind: 'long',
  },
]

const COMMENTS_SUMMARY_PROMPT = 'Summarise the top comments on this video.'

type PresetKind = 'short' | 'long' | 'comments'

function presetIcon(kind: PresetKind): ReactNode {
  if (kind === 'short') {
    return (
      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
        <path strokeLinecap="round" strokeLinejoin="round" d="M13 3L4 14h7l-1 7 9-11h-7l1-7z" />
      </svg>
    )
  }
  if (kind === 'long') {
    return (
      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
        <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 11h16M4 16h12M4 20h8" />
      </svg>
    )
  }
  return (
    <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z" />
    </svg>
  )
}

/** Recognize built-in opener prompts so the thread displays a compact badge
 *  rather than the full raw instruction sentence. */
function presetFor(content: string): { label: string; kind: PresetKind } | null {
  if (content === OPENERS[0].ask) return { label: t('Short summary'), kind: 'short' }
  if (content === OPENERS[1].ask) return { label: t('Long summary'), kind: 'long' }
  if (content === COMMENTS_SUMMARY_PROMPT) return { label: t('Summarise comments'), kind: 'comments' }
  return null
}

function threadLabel(title: string): string {
  return presetFor(title)?.label ?? title
}

const SUGGESTIONS_SPLIT_RE = /\n?\s*-{2,}\s*SUGGESTIONS\s*-{2,}\s*(?:\n|$)/i
const TRAILING_SUGGESTIONS_PREFIX_RE = /\n+-{1,3}(?:S(?:U(?:G(?:G(?:E(?:S(?:T(?:I(?:O(?:N(?:S(?:-{0,3})?)?)?)?)?)?)?)?)?)?)?)?$/i

/** Split a model reply into its prose body and up to 3 clickable follow-up questions. */
export function splitSuggestions(content: string, streaming = false): { body: string; suggestions: string[] } {
  const m = SUGGESTIONS_SPLIT_RE.exec(content)
  if (!m) {
    const body = streaming ? content.replace(TRAILING_SUGGESTIONS_PREFIX_RE, '') : content
    return { body, suggestions: [] }
  }
  const body = content.slice(0, m.index).trimEnd()
  const rest = content.slice(m.index + m[0].length)
  const suggestions = rest
    .split('\n')
    .map((line) => line.trim().replace(/^(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 3)
  return { body, suggestions }
}

function makeThreadId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `t-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

const TOOLBAR_BTN = 'inline-flex h-7 items-center justify-center gap-1 rounded-full bg-white/[0.08] text-shade-dd ring-1 ring-white/10 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-50'
const SUGGESTION_ROW = 'flex w-full items-center gap-2 rounded-xl bg-white/[0.06] px-3 py-2 text-left text-xs text-shade-ee ring-1 ring-white/10 transition-colors hover:bg-white/[0.13] hover:text-white'

function AskPanel({
  videoId, currentTime, getCurrentTime, onSeek, fillsPane, inPanel = false, hasCaptions = true, autoShortSummary = false,
}: Props) {
  const [threadId, setThreadId] = useState('')
  const [threads, setThreads] = useState<ThreadSummary[]>([])
  const [messages, setMessages] = useState<Msg[]>([])
  const [draft, setDraft] = useState('')
  // The answer being written, separate from `messages` so a half-arrived reply
  // is never mistaken for a finished turn — including by the "ask again" guard.
  const [pending, setPending] = useState<string | null>(null)
  const [pendingSource, setPendingSource] = useState<'transcript' | 'comments'>('transcript')
  const [error, setError] = useState('')
  // Set when the model was given only part of a very long transcript. Worth
  // saying: an answer read from 20 minutes of a 3-hour video is a different
  // claim from one read off the whole thing.
  const [covered, setCovered] = useState<[number, number] | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null)
  const [showHistory, setShowHistory] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const historyRef = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const autoTriedRef = useRef<string | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The live position, read at send time. A ref rather than a dep so a question
  // typed over ten seconds of playback doesn't rebuild `send` ten times.
  const atRef = useRef(currentTime ?? 0)
  if (currentTime !== undefined) atRef.current = currentTime
  const getAtRef = useRef(getCurrentTime)
  getAtRef.current = getCurrentTime
  const streamAbortRef = useRef<AbortController | null>(null)

  const abortStream = useCallback(() => {
    streamAbortRef.current?.abort()
    streamAbortRef.current = null
  }, [])

  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])
  useEffect(() => () => { abortStream() }, [videoId, threadId, abortStream])

  // Close the past-conversations menu when clicking outside or pressing Escape.
  useEffect(() => {
    if (!showHistory) return
    const onPointerDown = (e: PointerEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) setShowHistory(false)
    }
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setShowHistory(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [showHistory])

  // The thread this video already has. Cheap, and it means a conversation
  // survives a reload — and is still there when you come back to the video.
  useEffect(() => {
    let cancelled = false
    abortStream()
    setThreadId(''); setThreads([]); setMessages([]); setPending(null); setError('')
    setCovered(null); setLoaded(false); setScrolledUp(false); setCopiedIdx(null); setShowHistory(false)
    apiFetch(`/api/ask/${videoId}`, { quiet: true })
      .then((r) => (r.ok ? r.json() : { messages: [] }))
      .then((d) => {
        if (cancelled) return
        const msgs: Msg[] = Array.isArray(d?.messages) ? d.messages : []
        const activeId = typeof d?.thread_id === 'string' ? d.thread_id : ''
        const list: ThreadSummary[] = Array.isArray(d?.threads)
          ? d.threads
          : msgs.length
            ? [{ id: activeId, title: msgs.find((m) => m.role === 'user')?.content ?? msgs[0].content, count: msgs.length }]
            : []
        setThreadId(activeId)
        setThreads(list)
        setMessages(msgs)
        setLoaded(true)
      })
      .catch(() => { if (!cancelled) setLoaded(true) })
    return () => { cancelled = true }
  }, [videoId, abortStream])

  // Follow the answer as it's written, unless the reader has scrolled up to
  // re-read something — then leave them where they are.
  useEffect(() => {
    const box = scrollRef.current
    if (box && atBottom.current) box.scrollTop = box.scrollHeight
  }, [messages, pending])

  const onScroll = () => {
    const box = scrollRef.current
    if (!box) return
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40
    atBottom.current = nearBottom
    setScrolledUp(!nearBottom && box.scrollHeight > box.clientHeight + 80)
  }

  const jumpToBottom = () => {
    const box = scrollRef.current
    if (!box) return
    atBottom.current = true
    setScrolledUp(false)
    box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
  }

  const copyAnswer = (idx: number, content: string) => {
    void navigator.clipboard?.writeText(content).catch(() => {})
    setCopiedIdx(idx)
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopiedIdx(null), 1500)
  }

  const send = useCallback(async (question: string, source?: 'transcript' | 'comments', opts?: { auto?: boolean }) => {
    const q = question.trim()
    if (!q || pending !== null) return
    const effectiveSource = source ?? (hasCaptions ? 'transcript' : 'comments')
    const activeThreadId = threadId
    setError('')
    setCovered(null)
    setShowHistory(false)
    if (!opts?.auto) setDraft('')
    setMessages((m) => [...m, { role: 'user', content: q }])
    setPendingSource(effectiveSource)
    setPending('')
    atBottom.current = true
    setScrolledUp(false)

    let answer = ''
    let reachedServer = false
    abortStream()
    const controller = new AbortController()
    streamAbortRef.current = controller
    const { signal } = controller
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    const onAbort = () => { void reader?.cancel().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const payloadBody: Record<string, unknown> = {
        question: q,
        at: getAtRef.current ? getAtRef.current() : atRef.current,
        lang: getLang(),
        suggest_followups: true,
      }
      if (effectiveSource === 'comments') {
        payloadBody.source = 'comments'
      }
      if (activeThreadId) {
        payloadBody.thread_id = activeThreadId
      }
      const res = await apiFetch(`/api/ask/${videoId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadBody),
        // 422 is "this video has no transcript/comments", which the panel says
        // in its own words below; the toast would repeat it in the corner.
        quietStatuses: [422],
        signal,
      })
      if (signal.aborted) return
      if (!res.ok || !res.body) {
        // Nothing was saved server-side before the first token, so the question
        // goes back in the box rather than sitting in a thread that doesn't
        // have it. Retrying is then one press.
        setMessages((m) => m.slice(0, -1))
        if (!opts?.auto) setDraft(q)
        setError(res.status === 422
          ? (effectiveSource === 'comments'
            ? t('There are no comments to summarise on this video.')
            : t('This video has no transcript, so there\'s nothing to read.'))
          : t('That question didn’t get through. Try again.'))
        return
      }

      reachedServer = true
      reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (signal.aborted || done) break
        buf += decoder.decode(value, { stream: true })
        // Server-sent events are separated by a blank line; the tail of the
        // buffer is a frame that hasn't finished arriving.
        const frames = buf.split('\n\n')
        buf = frames.pop() ?? ''
        for (const frame of frames) {
          if (signal.aborted) break
          for (const line of frame.split('\n')) {
            if (signal.aborted) break
            if (!line.startsWith('data:')) continue
            let payload: { delta?: string; error?: string; done?: boolean; covered?: [number, number]; truncated?: boolean }
            try { payload = JSON.parse(line.slice(5)) } catch { continue }
            if (payload.delta) {
              answer += payload.delta
              setPending(answer)
            }
            if (payload.error) setError(t('The answer stopped early.'))
            if (payload.done && payload.truncated && payload.covered) setCovered(payload.covered)
          }
        }
      }
    } catch {
      if (!signal.aborted) setError(t('The answer stopped early.'))
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (streamAbortRef.current === controller) streamAbortRef.current = null
      if (!signal.aborted) {
        // Whatever arrived is kept — the server saved the same partial, so the
        // panel and a reload agree about what was said.
        if (answer) setMessages((m) => [...m, { role: 'assistant', content: answer }])
        if (reachedServer) {
          const nowIso = new Date().toISOString()
          setThreads((prev) => {
            const existing = prev.find((th) => th.id === activeThreadId)
            const updated: ThreadSummary = existing
              ? { ...existing, count: existing.count + (answer ? 2 : 1), updated_at: nowIso }
              : { id: activeThreadId, title: q, count: answer ? 2 : 1, updated_at: nowIso }
            return [updated, ...prev.filter((th) => th.id !== activeThreadId)]
          })
        }
        setPending(null)
      }
    }
  }, [videoId, threadId, pending, hasCaptions, abortStream])

  // Auto-trigger Short summary once per video when the user opens an empty AI tab.
  useEffect(() => {
    if (!autoShortSummary || !loaded || pending !== null) return
    if (autoTriedRef.current === videoId) return
    if (messages.length > 0 || threads.length > 0) {
      autoTriedRef.current = videoId
      return
    }
    if (!hasCaptions) return
    autoTriedRef.current = videoId
    void send(OPENERS[0].ask, 'transcript', { auto: true })
  }, [autoShortSummary, loaded, videoId, messages.length, threads.length, hasCaptions, pending, send])

  const startNewConversation = () => {
    if (pending !== null) return
    autoTriedRef.current = videoId
    setThreadId(makeThreadId())
    setMessages([])
    setError('')
    setCovered(null)
    setScrolledUp(false)
    setCopiedIdx(null)
    setShowHistory(false)
  }

  const selectThread = async (id: string) => {
    setShowHistory(false)
    if (pending !== null) return
    if (id === threadId && messages.length > 0) return
    autoTriedRef.current = videoId
    setError('')
    setCovered(null)
    setScrolledUp(false)
    setCopiedIdx(null)
    try {
      const r = await apiFetch(`/api/ask/${videoId}?thread_id=${encodeURIComponent(id)}`, { quiet: true })
      if (!r.ok) return
      const d = await r.json()
      setThreadId(typeof d?.thread_id === 'string' ? d.thread_id : id)
      setMessages(Array.isArray(d?.messages) ? d.messages : [])
      if (Array.isArray(d?.threads)) setThreads(d.threads)
    } catch {
      // Keep the current view if switching fails.
    }
  }

  const deleteThread = async (id: string) => {
    if (pending !== null) return
    await apiFetch(`/api/ask/${videoId}?thread_id=${encodeURIComponent(id)}`, { method: 'DELETE' })
    const remaining = threads.filter((th) => th.id !== id)
    setThreads(remaining)
    if (id !== threadId) return
    if (remaining.length > 0) {
      await selectThread(remaining[0].id)
    } else {
      startNewConversation()
    }
  }

  const busy = pending !== null
  const empty = loaded && !messages.length && !busy
  const hasLongSummary = messages.some((m) => m.role === 'user' && m.content === OPENERS[1].ask)
  const hasCommentsSummary = messages.some((m) => m.role === 'user' && m.content === COMMENTS_SUMMARY_PROMPT)
  const showTopBar = threads.length > 0 || messages.length > 0
  const showLongSuggestion = hasCaptions && !hasLongSummary
  const showCommentsSuggestion = !hasCommentsSummary

  // In the panel, the body size every other tab reads at (`--panel-body`, see
  // .panel-type) and the same snug leading, so switching tabs doesn't change
  // the size of the words. The page's tab keeps its roomier answer text.
  const text = inPanel ? 'text-(length:--panel-body)' : 'text-sm'
  const answerBody = `${inPanel ? `${text} leading-relaxed` : 'text-sm leading-relaxed'} text-shade-dd [overflow-wrap:anywhere]`
  const answerCard = inPanel
    ? 'rounded-2xl bg-white/[0.05] px-3.5 py-2.5 ring-1 ring-white/[0.08]'
    : 'rounded-2xl bg-white/[0.04] px-3.5 py-2.5 ring-1 ring-white/[0.06]'

  return (
    <div className={`flex flex-col ${inPanel ? 'min-h-0 flex-1 pb-3' : fillsPane ? 'lg:min-h-0 lg:flex-1' : ''}`}>
      {/* Thread toolbar: compact icon controls for Past conversations (left) + New conversation (right). */}
      {showTopBar && (
        <div ref={historyRef} className={`relative mb-2 flex items-center justify-between gap-2 border-b border-white/[0.08] pb-1.5 ${inPanel ? 'mx-3' : ''}`}>
          {threads.length > 0 ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setShowHistory((v) => !v)}
              aria-expanded={showHistory}
              title={t('Past conversations')}
              aria-label={t('Past conversations')}
              className={`${TOOLBAR_BTN} px-2`}
            >
              <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                <circle cx="12" cy="12" r="9" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 7v5l3 2" />
              </svg>
              <span className="text-[11px] font-medium tabular-nums">{threads.length}</span>
            </button>
          ) : (
            <span />
          )}

          {messages.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={startNewConversation}
              title={t('New conversation')}
              aria-label={t('New conversation')}
              className={`${TOOLBAR_BTN} w-7`}
            >
              <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden>
                <path strokeLinecap="round" d="M12 5v14M5 12h14" />
              </svg>
            </button>
          )}

          {showHistory && (
            <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-56 overflow-y-auto overscroll-contain rounded-xl bg-shade-18/95 p-1 shadow-xl ring-1 ring-white/15 backdrop-blur-md">
              <p className="px-2 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-shade-88">
                {t('Past conversations')}
              </p>
              {threads.map((th) => {
                const active = th.id === threadId && messages.length > 0
                const label = threadLabel(th.title)
                const when = th.updated_at ? timeAgo(th.updated_at) : ''
                return (
                  <div
                    key={th.id || '__default__'}
                    className={`group flex items-center gap-1 rounded-lg transition-colors ${
                      active ? 'bg-white/12 text-white' : 'text-shade-dd hover:bg-white/[0.07] hover:text-white'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void selectThread(th.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
                    >
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? 'bg-tint-3ea6ff' : 'bg-white/20'}`} aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-xs">{label}</span>
                      {when && <span className="shrink-0 text-[10px] text-shade-88">{when}</span>}
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteThread(th.id)}
                      title={t('Delete conversation')}
                      aria-label={t('Delete conversation')}
                      className="mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-shade-88 transition-opacity hover:bg-white/15 hover:text-white hoverable:opacity-0 hoverable:group-hover:opacity-100 hoverable:focus-visible:opacity-100"
                    >
                      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                        <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Conversation messages */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className={`flex-1 space-y-3 overflow-y-auto ${
            inPanel ? 'min-h-0 overscroll-contain px-3 py-1'
              : `rounded-xl bg-shade-1a p-3 ${fillsPane ? 'lg:h-full lg:max-h-none' : 'max-h-[26rem] lg:max-h-[34rem]'}`
          }`}
        >
          {empty && (
            <div className="space-y-1.5 py-1">
              {hasCaptions && OPENERS.map((o) => (
                <button
                  key={o.label}
                  type="button"
                  onClick={() => void send(o.ask, 'transcript')}
                  className={SUGGESTION_ROW}
                >
                  <span className="text-tint-3ea6ff">{presetIcon(o.kind)}</span>
                  <span className="flex-1 leading-snug">{t(o.label)}</span>
                </button>
              ))}
              <button
                type="button"
                onClick={() => void send(COMMENTS_SUMMARY_PROMPT, 'comments')}
                className={SUGGESTION_ROW}
              >
                <span className="text-tint-3ea6ff">{presetIcon('comments')}</span>
                <span className="flex-1 leading-snug">{t('Summarise comments')}</span>
              </button>
            </div>
          )}

          {messages.map((m, i) => {
            if (m.role === 'user') {
              const preset = presetFor(m.content)
              if (preset) {
                return (
                  <div key={i} className="flex justify-end">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-tint-3ea6ff/15 px-2.5 py-1 text-xs font-medium text-tint-3ea6ff ring-1 ring-tint-3ea6ff/25">
                      {presetIcon(preset.kind)}
                      {preset.label}
                    </span>
                  </div>
                )
              }
              return (
                <div
                  key={i}
                  className={`ml-auto max-w-[85%] rounded-2xl rounded-br-sm bg-white/15 px-3 py-2 ${text} text-white ring-1 ring-white/10 [overflow-wrap:anywhere]`}
                >
                  {m.content}
                </div>
              )
            }
            const copied = copiedIdx === i
            const { body: cleanBody, suggestions } = splitSuggestions(m.content)
            const isLatestReply = !busy && i === messages.length - 1
            const hasFollowups = isLatestReply && (suggestions.length > 0 || showLongSuggestion || showCommentsSuggestion)
            return (
              <div key={i} className="space-y-2">
                <div className={`group relative ${answerCard}`}>
                  <div className={answerBody}>
                    {renderMarkdown(cleanBody, onSeek)}
                  </div>
                  <div className="mt-1.5 flex justify-end">
                    <button
                      type="button"
                      onClick={() => copyAnswer(i, cleanBody)}
                      title={copied ? t('Copied') : t('Copy')}
                      aria-label={copied ? t('Copied') : t('Copy')}
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-opacity ${
                        copied
                          ? 'bg-tint-7ac77a/15 text-tint-7ac77a'
                          : 'text-shade-99 hover:bg-white/10 hover:text-white hoverable:opacity-0 hoverable:group-hover:opacity-100 hoverable:focus-visible:opacity-100'
                      }`}
                    >
                      {copied ? (
                        <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      ) : (
                        <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                          <rect x="9" y="9" width="13" height="13" rx="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                      )}
                      {copied ? t('Copied') : t('Copy')}
                    </button>
                  </div>
                </div>
                {hasFollowups && (
                  <div className="space-y-1.5">
                    {suggestions.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => void send(q)}
                        className={SUGGESTION_ROW}
                      >
                        <svg className="h-3.5 w-3.5 shrink-0 text-tint-3ea6ff" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M9 18l6-6-6-6" />
                        </svg>
                        <span className="flex-1 leading-snug">{q}</span>
                      </button>
                    ))}
                    {showLongSuggestion && (
                      <button
                        type="button"
                        onClick={() => void send(OPENERS[1].ask, 'transcript')}
                        className={SUGGESTION_ROW}
                      >
                        <span className="text-tint-3ea6ff">{presetIcon('long')}</span>
                        <span className="flex-1 leading-snug">{t('Long summary')}</span>
                      </button>
                    )}
                    {showCommentsSuggestion && (
                      <button
                        type="button"
                        onClick={() => void send(COMMENTS_SUMMARY_PROMPT, 'comments')}
                        className={SUGGESTION_ROW}
                      >
                        <span className="text-tint-3ea6ff">{presetIcon('comments')}</span>
                        <span className="flex-1 leading-snug">{t('Summarise comments')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {busy && (
            <div className={answerCard}>
              <div className={answerBody}>
                {pending ? (
                  <>
                    {renderMarkdown(splitSuggestions(pending, true).body, onSeek)}
                    <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-tint-3ea6ff align-middle" aria-hidden />
                  </>
                ) : (
                  <span className="inline-flex items-center gap-2 text-xs text-shade-aa">
                    <span className="inline-flex gap-1" aria-hidden>
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-tint-3ea6ff" />
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-tint-3ea6ff [animation-delay:150ms]" />
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-tint-3ea6ff [animation-delay:300ms]" />
                    </span>
                    {pendingSource === 'comments' ? t('Reading the comments…') : t('Reading the transcript…')}
                  </span>
                )}
              </div>
            </div>
          )}

          {covered && (
            <p className="rounded-lg bg-white/[0.05] px-2.5 py-1.5 text-[11px] text-shade-aa ring-1 ring-white/[0.08]">
              {t('This video is too long to read whole — the answer covers {from}–{to}.', { from: formatTime(covered[0]), to: formatTime(covered[1]) })}
            </p>
          )}
          {error && (
            <p className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-tint-f28b82 ring-1 ring-red-400/20">
              {error}
            </p>
          )}
        </div>

        {scrolledUp && (
          <button
            type="button"
            onClick={jumpToBottom}
            title={t('Scroll to bottom')}
            aria-label={t('Scroll to bottom')}
            className={`absolute bottom-2 ${inPanel ? 'right-4' : 'right-2'} flex h-7 w-7 items-center justify-center rounded-full bg-shade-1a/90 text-shade-dd shadow-md ring-1 ring-white/15 backdrop-blur-sm transition-colors hover:bg-white/20 hover:text-white`}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 5v14m0 0-5-5m5 5 5-5" />
            </svg>
          </button>
        )}
      </div>

      {/* Composer */}
      <div className={`mt-2 flex items-end gap-1.5 rounded-2xl bg-white/[0.07] p-1.5 pl-3 ring-1 ring-white/10 transition-colors focus-within:bg-white/[0.10] focus-within:ring-white/25 ${inPanel ? 'mx-3' : ''}`}>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter writes a second line. Skip IME confirmation
              // (keyCode 229 covers Safari's inverted compositionend/keydown order).
              // Escape gives the keyboard back to the player, like the transcript search.
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                void send(draft)
              }
              if (e.key === 'Escape') { e.stopPropagation(); e.currentTarget.blur() }
            }}
            rows={1}
            placeholder={t('Ask about this video')}
            className={`max-h-28 min-h-8 flex-1 resize-none bg-transparent py-1.5 ${text} leading-snug text-white placeholder:text-shade-88 focus:outline-none [field-sizing:content]`}
          />
          <button
            type="button"
            onClick={() => void send(draft)}
            disabled={busy || !draft.trim()}
            aria-label={t('Send question')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-tint-3ea6ff text-black transition-colors hover:bg-tint-65b8ff disabled:bg-white/10 disabled:text-shade-66"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5m0 0-6 6m6-6 6 6" />
            </svg>
          </button>
      </div>
    </div>
  )
}

export default memo(AskPanel)
