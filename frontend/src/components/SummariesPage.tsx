import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { VideoItem, WatchProgress } from '../App'
import AskPanel from './AskPanel'
import VideoCard from './VideoCard'
import { renderMarkdown } from '../lib/markdown'
import { timeAgo } from '../lib/time'
import { t, tn } from '../lib/i18n'

export type SummaryKind = 'short' | 'long' | 'comments'

export type SummaryEntry = {
  kind: SummaryKind
  content: string
  created_at: string | null
}

export type SummaryFeedItem = VideoItem & {
  summaries: SummaryEntry[]
  updated_at: string | null
  running_length?: string | null
}

type Props = {
  items: SummaryFeedItem[]
  totalCount?: number
  loading: boolean
  query?: string
  sort?: string
  topbarHeight?: number
  focusVideo?: { videoId: string; seq: number } | null
  onRefresh: () => void
  onOpenVideo: (video: VideoItem, opts?: { startAt?: number | null; panel?: 'transcript' | 'ask' | null }) => void
  onChannelClick: (channelId: string) => void
  watchLaterIds?: Set<string>
  onToggleWatchLater?: (video: VideoItem) => void
  onDownload?: (video: VideoItem) => void
  downloadIds?: Set<string>
  progressById?: Map<string, WatchProgress>
}

const KIND_ORDER: SummaryKind[] = ['short', 'long', 'comments']

function kindLabel(kind: SummaryKind): string {
  if (kind === 'short') return t('Short summary')
  if (kind === 'long') return t('Long summary')
  return t('Summarise comments')
}

function kindIcon(kind: SummaryKind): ReactNode {
  if (kind === 'short') {
    return (
      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M13 3L4 14h7l-1 7 9-11h-7l1-7z" />
      </svg>
    )
  }
  if (kind === 'long') {
    return (
      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 11h16M4 16h12M4 20h8" />
      </svg>
    )
  }
  return (
    <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z" />
    </svg>
  )
}

function isLongContent(content: string): boolean {
  return content.length > 900 || content.split('\n').length > 12
}

function SummaryRow({
  item,
  forcedKind,
  chatOpen,
  highlighted,
  isHovered,
  onHover,
  sort,
  isWatchLater,
  onToggleWatchLater,
  onDownload,
  isDownloaded,
  watchProgress,
  onOpenChat,
  onOpenVideo,
  onChannelClick,
}: {
  item: SummaryFeedItem
  forcedKind: SummaryKind | null
  chatOpen: boolean
  highlighted: boolean
  isHovered: boolean
  onHover: (id: string | null) => void
  sort?: string
  isWatchLater?: boolean
  onToggleWatchLater?: (video: VideoItem) => void
  onDownload?: (video: VideoItem) => void
  isDownloaded?: boolean
  watchProgress?: WatchProgress
  onOpenChat: (item: SummaryFeedItem) => void
  onOpenVideo: Props['onOpenVideo']
  onChannelClick: Props['onChannelClick']
}) {
  const [selectedKind, setSelectedKind] = useState<SummaryKind>(item.summaries[0]?.kind ?? 'short')
  const [expanded, setExpanded] = useState(highlighted)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (highlighted) setExpanded(true)
  }, [highlighted])

  const activeEntry = useMemo(() => {
    if (forcedKind) {
      const match = item.summaries.find(s => s.kind === forcedKind)
      if (match) return match
    }
    return item.summaries.find(s => s.kind === selectedKind) ?? item.summaries[0]
  }, [item.summaries, forcedKind, selectedKind])

  if (!activeEntry) return null

  const collapsible = isLongContent(activeEntry.content)
  const when = activeEntry.created_at || item.updated_at || ''
  const whenLabel = when ? timeAgo(when) : ''

  async function handleCopy() {
    if (!activeEntry) return
    try {
      await navigator.clipboard.writeText(activeEntry.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch { /* clipboard unavailable */ }
  }

  return (
    <article
      data-summary-video-id={item.youtube_id}
      className={`rounded-xl border bg-shade-16 transition-colors flex flex-col @[680px]:flex-row ${
        chatOpen || highlighted ? 'border-tint-3ea6ff/50 ring-1 ring-tint-3ea6ff/20' : 'border-shade-27'
      }`}
    >
      {/* Left: standard home-feed VideoCard (hover preview, badges, actions, metadata) */}
      <div className="w-full @[680px]:w-[310px] @[900px]:w-[350px] shrink-0 p-3.5 border-b @[680px]:border-b-0 @[680px]:border-r border-shade-27/70 bg-shade-1a/35 rounded-t-xl @[680px]:rounded-tr-none @[680px]:rounded-l-xl">
        <VideoCard
          video={item}
          isHovered={isHovered}
          onHover={onHover}
          onChannelClick={onChannelClick}
          sort={sort}
          isWatchLater={isWatchLater}
          onToggleWatchLater={onToggleWatchLater}
          onDownload={onDownload}
          isDownloaded={isDownloaded}
          watchProgress={watchProgress}
        />
      </div>

      {/* Right: Summary header & rendered markdown */}
      <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-shade-27/70 bg-shade-1a/40 @[680px]:rounded-tr-xl">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {item.summaries.length > 1 ? (
              <div className="inline-flex items-center gap-1 rounded-lg bg-shade-0f p-0.5 border border-shade-27" role="tablist">
                {item.summaries.map(entry => {
                  const active = entry.kind === activeEntry.kind
                  return (
                    <button
                      key={entry.kind}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setSelectedKind(entry.kind)
                        setExpanded(false)
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        active
                          ? 'bg-shade-27 text-white'
                          : 'text-shade-aa hover:text-white'
                      }`}
                    >
                      {kindIcon(entry.kind)}
                      <span>{kindLabel(entry.kind)}</span>
                    </button>
                  )
                })}
              </div>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-shade-27/80 px-2.5 py-1 text-xs font-medium text-shade-dd">
                {kindIcon(activeEntry.kind)}
                <span>{kindLabel(activeEntry.kind)}</span>
              </span>
            )}

            {whenLabel && (
              <span className="text-xs text-shade-99">{whenLabel}</span>
            )}
            {item.running_length && (
              <span className="inline-flex items-center gap-1 text-xs text-blue-400">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
                {t('Summarising…')}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium text-shade-aa hover:text-white hover:bg-shade-27 transition-colors"
              title={t('Copy summary')}
            >
              {copied ? (
                <>
                  <svg className="w-3.5 h-3.5 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                  </svg>
                  <span className="text-emerald-400">{t('Copied')}</span>
                </>
              ) : (
                <>
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                  <span>{t('Copy')}</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => onOpenChat(item)}
              aria-expanded={chatOpen}
              aria-pressed={chatOpen}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                chatOpen
                  ? 'bg-tint-3ea6ff/15 text-tint-3ea6ff ring-1 ring-tint-3ea6ff/30'
                  : 'text-shade-aa hover:text-white hover:bg-shade-27'
              }`}
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8L12 3z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
              </svg>
              <span>{t('Ask AI')}</span>
            </button>
          </div>
        </div>

        {/* Summary body with clickable timestamps */}
        <div className="flex-1 px-5 py-4">
          <div
            className={`relative text-sm leading-relaxed text-shade-dd ${
              collapsible && !expanded ? 'max-h-72 overflow-hidden' : ''
            }`}
          >
            {renderMarkdown(activeEntry.content, (sec) => onOpenVideo(item, { startAt: sec }))}
            {collapsible && !expanded && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-shade-16 to-transparent" />
            )}
          </div>
          {collapsible && (
            <button
              type="button"
              onClick={() => setExpanded(e => !e)}
              className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-blue-400 hover:text-blue-300 transition-colors"
            >
              {expanded ? t('Show less') : t('Show more')}
            </button>
          )}
        </div>
      </div>
    </article>
  )
}

export default function SummariesPage({
  items,
  totalCount,
  loading,
  query = '',
  sort,
  topbarHeight = 56,
  focusVideo = null,
  onRefresh,
  onOpenVideo,
  onChannelClick,
  watchLaterIds,
  onToggleWatchLater,
  onDownload,
  downloadIds,
  progressById,
}: Props) {
  const [kindFilter, setKindFilter] = useState<'all' | SummaryKind>('all')
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [chatItem, setChatItem] = useState<SummaryFeedItem | null>(null)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [panelWidth, setPanelWidth] = useState<number | null>(null)

  const allTotal = totalCount ?? items.length

  // When arriving from a summary notification, clear filters, highlight & expand
  // that video's summary card, and scroll it into view once loaded.
  useEffect(() => {
    if (!focusVideo) return
    setKindFilter('all')
    const target = items.find(i => i.youtube_id === focusVideo.videoId)
    if (!target) return
    setHighlightedId(target.youtube_id)
    const raf = window.requestAnimationFrame(() => {
      const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(target.youtube_id)
        : target.youtube_id.replace(/"/g, '\\"')
      const el = document.querySelector(`[data-summary-video-id="${safeId}"]`)
      el?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [focusVideo, items])

  const resizeCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => { resizeCleanupRef.current?.() }, [])

  const startResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    resizeCleanupRef.current?.()
    const onMove = (ev: PointerEvent) => {
      const maxW = Math.max(460, Math.floor(window.innerWidth * 0.65))
      const next = Math.min(maxW, Math.max(380, window.innerWidth - ev.clientX))
      setPanelWidth(next)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', cleanup)
      window.removeEventListener('pointercancel', cleanup)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null
    }
    resizeCleanupRef.current = cleanup
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', cleanup)
    window.addEventListener('pointercancel', cleanup)
  }, [])

  const closeChat = useCallback(() => {
    setChatItem(null)
    onRefresh()
  }, [onRefresh])

  const chatItemRef = useRef(chatItem)
  chatItemRef.current = chatItem

  const toggleChat = useCallback((item: SummaryFeedItem) => {
    const prev = chatItemRef.current
    if (prev?.youtube_id === item.youtube_id) {
      setChatItem(null)
      onRefresh()
      return
    }
    setChatItem(item)
    if (prev) onRefresh()
  }, [onRefresh])

  useEffect(() => {
    if (!chatItem) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeChat()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [chatItem, closeChat])

  const kindCounts = useMemo(() => {
    const counts: Record<SummaryKind, number> = { short: 0, long: 0, comments: 0 }
    for (const item of items) {
      for (const entry of item.summaries) {
        counts[entry.kind] += 1
      }
    }
    return counts
  }, [items])

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter(item => {
      if (kindFilter !== 'all' && !item.summaries.some(s => s.kind === kindFilter)) {
        return false
      }
      if (!q) return true
      if (item.title.toLowerCase().includes(q)) return true
      if ((item.channel_name || '').toLowerCase().includes(q)) return true
      return item.summaries.some(s => s.content.toLowerCase().includes(q))
    })
  }, [items, kindFilter, query])

  if (loading && allTotal === 0) {
    return (
      <div className="flex items-center justify-center h-64 text-shade-aa text-sm">
        {t('Loading summaries…')}
      </div>
    )
  }

  if (allTotal === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[18rem] px-6 text-center gap-3 text-shade-aa">
        <svg className="w-12 h-12 text-shade-99" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8L12 3z" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 17h14M5 21h9" />
        </svg>
        <p className="text-sm text-white font-medium">{t('No summaries yet.')}</p>
        <p className="text-xs text-shade-99 max-w-md">
          {t('Open any video’s Ask AI tab or use Summarise on a video card to gather summaries here.')}
        </p>
      </div>
    )
  }

  const panelTop = Math.max(0, topbarHeight)

  return (
    <div className="flex items-start min-h-full">
      {/* Left column: Summaries feed (container-queried so card+summary rows adapt cleanly beside the Ask AI panel) */}
      <div className="flex-1 min-w-0 @container">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-5">
          {/* Header */}
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-baseline gap-2.5">
              <h1 className="text-lg font-semibold text-white">{t('Summaries')}</h1>
              <span className="text-xs text-shade-99">
                {tn(visibleItems.length, '{n} video', '{n} videos')}
              </span>
            </div>

            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-full bg-shade-27 px-3 py-1.5 text-xs font-medium text-white hover:bg-shade-3a disabled:opacity-60 transition-colors"
            >
              <svg
                className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                />
              </svg>
              <span>{t('Refresh')}</span>
            </button>
          </div>

          {/* Summary kind filter pills */}
          <div className="flex flex-wrap items-center gap-2 mb-5">
            <button
              type="button"
              onClick={() => setKindFilter('all')}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                kindFilter === 'all'
                  ? 'bg-white text-black'
                  : 'bg-shade-27 text-shade-aa hover:bg-shade-3a hover:text-white'
              }`}
            >
              <span>{t('All')}</span>
              <span className={`text-[11px] tabular-nums ${kindFilter === 'all' ? 'text-black/70' : 'text-shade-99'}`}>
                {items.length}
              </span>
            </button>

            {KIND_ORDER.map(kind => {
              const count = kindCounts[kind]
              if (count === 0 && kindFilter !== kind) return null
              const active = kindFilter === kind
              return (
                <button
                  key={kind}
                  type="button"
                  onClick={() => setKindFilter(kind)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-white text-black'
                      : 'bg-shade-27 text-shade-aa hover:bg-shade-3a hover:text-white'
                  }`}
                >
                  {kindIcon(kind)}
                  <span>{kindLabel(kind)}</span>
                  <span className={`text-[11px] tabular-nums ${active ? 'text-black/70' : 'text-shade-99'}`}>
                    {count}
                  </span>
                </button>
              )
            })}
          </div>

          {/* Results */}
          {visibleItems.length === 0 ? (
            <div className="flex items-center justify-center h-32 text-shade-99 text-sm">
              {query.trim()
                ? t('No summaries match “{q}”.', { q: query.trim() })
                : t('No summaries match this filter.')}
            </div>
          ) : (
            <div className="space-y-4">
              {visibleItems.map(item => (
                <SummaryRow
                  key={item.youtube_id}
                  item={item}
                  forcedKind={kindFilter === 'all' ? null : kindFilter}
                  chatOpen={chatItem?.youtube_id === item.youtube_id}
                  highlighted={highlightedId === item.youtube_id}
                  isHovered={hoveredId === item.youtube_id}
                  onHover={setHoveredId}
                  sort={sort}
                  isWatchLater={watchLaterIds?.has(item.youtube_id)}
                  onToggleWatchLater={onToggleWatchLater}
                  onDownload={onDownload}
                  isDownloaded={downloadIds?.has(item.youtube_id)}
                  watchProgress={progressById?.get(item.youtube_id)}
                  onOpenChat={toggleChat}
                  onOpenVideo={onOpenVideo}
                  onChannelClick={onChannelClick}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right panel on desktop (docked & resizable beside the feed); overlay drawer on smaller screens */}
      {chatItem && (
        <>
          <div
            className="fixed inset-0 z-40 bg-scrim/45 backdrop-blur-[1px] lg:hidden"
            onClick={closeChat}
            aria-hidden="true"
          />
          <aside
            role="complementary"
            aria-label={t('Ask AI')}
            style={{
              '--panel-top': `${panelTop}px`,
              ...(panelWidth ? { '--panel-width': `${panelWidth}px` } : {}),
            } as CSSProperties}
            className={`fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l border-shade-27 bg-shade-12 shadow-2xl lg:sticky lg:inset-y-auto lg:right-auto lg:top-[var(--panel-top)] lg:z-auto lg:h-[calc(100dvh-var(--panel-top))] lg:max-w-none lg:shrink-0 lg:shadow-none ${
              panelWidth ? 'lg:w-[var(--panel-width)]' : 'lg:w-[500px] xl:w-[580px] 2xl:w-[660px]'
            }`}
          >
            {/* Drag handle on the left edge (desktop) to resize the panel */}
            <div
              onPointerDown={startResize}
              aria-hidden="true"
              className="hidden lg:block absolute inset-y-0 -left-1.5 w-3 cursor-col-resize z-10 group"
            >
              <div className="mx-auto h-full w-0.5 bg-transparent group-hover:bg-tint-3ea6ff/60 transition-colors" />
            </div>
            {/* Panel header */}
            <div className="flex items-center gap-3 border-b border-shade-27 bg-shade-16 px-4 py-3 shrink-0">
              <button
                type="button"
                data-theme="dark"
                onClick={() => onOpenVideo(chatItem)}
                className="relative w-16 aspect-video shrink-0 rounded-md overflow-hidden bg-black group"
                title={t('Open video')}
                aria-label={t('Open video')}
              >
                <img
                  src={chatItem.thumbnail_url}
                  alt=""
                  className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-105"
                />
              </button>
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => onOpenVideo(chatItem)}
                  className="block w-full truncate text-left text-sm font-semibold text-white hover:text-blue-400 transition-colors"
                >
                  {chatItem.title}
                </button>
                {chatItem.channel_name && (
                  <p className="truncate text-xs text-shade-aa mt-0.5">{chatItem.channel_name}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => onOpenVideo(chatItem)}
                title={t('Open video')}
                aria-label={t('Open video')}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-shade-aa hover:bg-shade-27 hover:text-white transition-colors"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M8 5v14l11-7z" />
                </svg>
              </button>
              <button
                type="button"
                onClick={closeChat}
                title={t('Close the chat')}
                aria-label={t('Close the chat')}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-shade-aa hover:bg-shade-27 hover:text-white transition-colors"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden="true">
                  <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>

            {/* Embedded Ask AI thread */}
            <div
              className="flex min-h-0 flex-1 flex-col pt-2"
              style={{ '--panel-body': '0.875rem' } as CSSProperties}
            >
              <AskPanel
                key={chatItem.youtube_id}
                videoId={chatItem.youtube_id}
                currentTime={0}
                onSeek={(sec) => onOpenVideo(chatItem, { startAt: sec })}
                fillsPane
                inPanel
                autoShortSummary={false}
              />
            </div>
          </aside>
        </>
      )}
    </div>
  )
}
