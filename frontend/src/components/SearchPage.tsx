import { useState, useEffect, useCallback, useId, useRef } from 'react'
import { apiFetch } from '../lib/api'
import VideoRow from './VideoRow'
import type { VideoItem, WatchProgress } from '../App'
import type { SearchMode } from './TopBar'
import { getLang, t } from '../lib/i18n'

type ChannelHit = {
  youtube_id: string
  title: string
  thumbnail_url: string
}

type YouTubeChannelHit = ChannelHit & {
  handle?: string
  subscriber_text?: string
  in_feed?: boolean
}

type Props = {
  query: string
  mode?: SearchMode
  onModeChange?: (mode: SearchMode) => void
  // Incremented when the user presses Enter or picks a suggestion, triggering
  // YouTube search immediately without waiting for the typing debounce.
  submitSeq?: number
  onChannelClick: (channelId: string) => void
  onChannelAdded?: () => void
  sort?: string
  watchLaterIds?: Set<string>
  onToggleWatchLater?: (video: VideoItem) => void
  onDownload?: (video: VideoItem) => void
  downloadIds?: Set<string>
  onHideChannel?: (channelId: string) => void
  progressById?: Map<string, WatchProgress>
}

const SEARCH_PAGE_SIZE = 30

export default function SearchPage({
  query,
  mode = 'feed',
  onModeChange,
  submitSeq = 0,
  onChannelClick,
  onChannelAdded,
  sort,
  watchLaterIds,
  onToggleWatchLater,
  onDownload,
  downloadIds,
  onHideChannel,
  progressById,
}: Props) {
  const tabsId = useId()
  const feedTabRef = useRef<HTMLButtonElement>(null)
  const ytTabRef = useRef<HTMLButtonElement>(null)

  // My Feed search state (Meilisearch)
  const [channels, setChannels] = useState<ChannelHit[]>([])
  const [videos, setVideos] = useState<VideoItem[]>([])
  const [videosTotal, setVideosTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const loadingMoreRef = useRef(false)

  // Global YouTube search state
  const [ytChannels, setYtChannels] = useState<YouTubeChannelHit[]>([])
  const [ytVideos, setYtVideos] = useState<VideoItem[]>([])
  const [ytContinuation, setYtContinuation] = useState<string | null>(null)
  const [ytLoading, setYtLoading] = useState(false)
  const [ytError, setYtError] = useState(false)
  const [ytRetrySeq, setYtRetrySeq] = useState(0)
  const [addingChannelIds, setAddingChannelIds] = useState<Set<string>>(() => new Set())
  const ytLoadingMoreRef = useRef(false)
  const lastYtQueryRef = useRef('')
  const prevSubmitSeqRef = useRef(submitSeq)

  // Fetch one page of My Feed results; append video hits unless replacing.
  const fetchPage = useCallback(async (q: string, offset: number, replace: boolean, signal?: AbortSignal) => {
    const res = await apiFetch(
      `/api/search?q=${encodeURIComponent(q)}&offset=${offset}&limit=${SEARCH_PAGE_SIZE}`,
      signal ? { signal } : {},
    )
    if (!res.ok) return
    const data = await res.json()
    if (replace) setChannels(data.channels || [])
    setVideosTotal(data.videos_total || 0)
    setVideos((prev) => replace ? (data.videos || []) : [...prev, ...(data.videos || [])])
  }, [])

  // Debounce My Feed queries so we search as the user pauses, not every keystroke.
  useEffect(() => {
    if (mode !== 'feed') return
    const q = query.trim()
    if (!q) {
      setChannels([]); setVideos([]); setVideosTotal(0); setLoading(false)
      return
    }
    setLoading(true)
    const ctrl = new AbortController()
    const id = setTimeout(async () => {
      try {
        await fetchPage(q, 0, true, ctrl.signal)
      } catch { /* aborted or offline */ } finally {
        setLoading(false)
      }
    }, 150)
    return () => { clearTimeout(id); ctrl.abort() }
  }, [query, mode, fetchPage])

  const loadMore = useCallback(async () => {
    const q = query.trim()
    if (loadingMoreRef.current || !q || videos.length >= videosTotal) return
    loadingMoreRef.current = true
    try { await fetchPage(q, videos.length, false) }
    catch { /* ignore */ } finally { loadingMoreRef.current = false }
  }, [query, videos.length, videosTotal, fetchPage])

  // Fetch one page of global YouTube results.
  const fetchYouTubePage = useCallback(
    async (q: string, continuation: string | null, replace: boolean, signal?: AbortSignal) => {
      const params = new URLSearchParams({ hl: getLang() })
      if (continuation) params.set('continuation', continuation)
      else params.set('q', q)
      const res = await apiFetch(`/api/search/youtube?${params.toString()}`, signal ? { signal } : {})
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      if (replace) setYtChannels(data.channels || [])
      setYtContinuation(data.continuation || null)
      const incoming: VideoItem[] = data.videos || []
      setYtVideos((prev) => {
        if (replace) return incoming
        const seen = new Set(prev.map((v) => v.youtube_id))
        return [...prev, ...incoming.filter((v) => !seen.has(v.youtube_id))]
      })
    },
    [],
  )

  useEffect(() => {
    const submittedNow = submitSeq !== prevSubmitSeqRef.current
    prevSubmitSeqRef.current = submitSeq
    if (mode !== 'youtube') return
    const q = query.trim()
    if (!q) {
      lastYtQueryRef.current = ''
      setYtChannels([]); setYtVideos([]); setYtContinuation(null); setYtLoading(false); setYtError(false)
      return
    }
    // Immediate fetch on explicit submit, retry, or tab switch with a new query;
    // gentle debounce while typing so we don't fire on every keystroke.
    const delay = submittedNow || ytRetrySeq > 0 || lastYtQueryRef.current === '' ? 0 : 400
    setYtLoading(true)
    setYtError(false)
    const ctrl = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        lastYtQueryRef.current = q
        await fetchYouTubePage(q, null, true, ctrl.signal)
      } catch (err) {
        if ((err as { name?: string })?.name !== 'AbortError') setYtError(true)
      } finally {
        if (!ctrl.signal.aborted) setYtLoading(false)
      }
    }, delay)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [query, mode, submitSeq, ytRetrySeq, fetchYouTubePage])

  const loadMoreYouTube = useCallback(async () => {
    const q = query.trim()
    if (ytLoadingMoreRef.current || !q || !ytContinuation) return
    ytLoadingMoreRef.current = true
    try { await fetchYouTubePage(q, ytContinuation, false) }
    catch { /* ignore */ } finally { ytLoadingMoreRef.current = false }
  }, [query, ytContinuation, fetchYouTubePage])

  const addYouTubeChannel = async (channelId: string) => {
    setAddingChannelIds((prev) => new Set(prev).add(channelId))
    try {
      const res = await apiFetch('/api/channels/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: channelId }),
      })
      if (res.ok) {
        setYtChannels((prev) => prev.map((c) => (c.youtube_id === channelId ? { ...c, in_feed: true } : c)))
        onChannelAdded?.()
      }
    } finally {
      setAddingChannelIds((prev) => {
        const next = new Set(prev)
        next.delete(channelId)
        return next
      })
    }
  }

  const trimmed = query.trim()
  const feedTabId = `${tabsId}-feed`
  const ytTabId = `${tabsId}-youtube`

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      const target = e.currentTarget === feedTabRef.current ? ytTabRef.current : feedTabRef.current
      target?.focus()
    }
  }

  const tabsHeader = onModeChange && (
    <div
      role="tablist"
      aria-label={t('Search source')}
      className="flex items-center gap-6 border-b border-shade-27 mb-5"
    >
      <button
        ref={feedTabRef}
        id={feedTabId}
        type="button"
        role="tab"
        aria-selected={mode === 'feed'}
        tabIndex={mode === 'feed' ? 0 : -1}
        onClick={() => onModeChange('feed')}
        onKeyDown={handleTabKeyDown}
        className="relative pb-2.5 text-sm text-shade-aa hover:text-white aria-selected:text-white aria-selected:after:content-[''] aria-selected:after:absolute aria-selected:after:inset-x-0 aria-selected:after:bottom-0 aria-selected:after:border-b-2 aria-selected:after:border-white cursor-pointer transition-colors"
      >
        {t('My Feed')}
      </button>
      <button
        ref={ytTabRef}
        id={ytTabId}
        type="button"
        role="tab"
        aria-selected={mode === 'youtube'}
        tabIndex={mode === 'youtube' ? 0 : -1}
        onClick={() => onModeChange('youtube')}
        onKeyDown={handleTabKeyDown}
        className="relative pb-2.5 text-sm text-shade-aa hover:text-white aria-selected:text-white aria-selected:after:content-[''] aria-selected:after:absolute aria-selected:after:inset-x-0 aria-selected:after:bottom-0 aria-selected:after:border-b-2 aria-selected:after:border-white cursor-pointer transition-colors"
      >
        YouTube
      </button>
    </div>
  )

  if (!trimmed) {
    return (
      <div className="px-6 py-4">
        {tabsHeader}
        <div className="py-16 flex flex-col items-center justify-center text-shade-aa gap-3">
          <svg className="w-10 h-10 opacity-40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M17 10a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
          <p className="text-sm">{mode === 'youtube' ? t('Search YouTube') : t('Search for a channel or video')}</p>
        </div>
      </div>
    )
  }

  const feedEmpty = !loading && channels.length === 0 && videos.length === 0
  const ytEmpty = !ytLoading && !ytError && ytChannels.length === 0 && ytVideos.length === 0

  return (
    <div className="px-6 py-4">
      {tabsHeader}

      {mode === 'feed' ? (
        <div role="tabpanel" aria-labelledby={feedTabId}>
          {feedEmpty ? (
            <div className="flex flex-col items-center justify-center h-64 gap-3 text-shade-aa">
              <p className="text-sm">{t('No results for “{q}”', { q: trimmed })}</p>
              <p className="text-xs text-shade-99">{t('Try fewer or different words.')}</p>
              {onModeChange && (
                <button
                  type="button"
                  onClick={() => onModeChange('youtube')}
                  className="mt-1 px-4 py-1.5 rounded-full bg-shade-27 hover:bg-shade-3a text-xs font-medium text-white transition-colors cursor-pointer"
                >
                  {t('Search on YouTube')}
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Channels section */}
              {channels.length > 0 && (
                <section className="mb-8">
                  <h2 className="text-lg font-semibold text-white mb-3">{t('Channels')}</h2>
                  <div className="flex flex-col gap-1">
                    {channels.map((c) => (
                      <button
                        key={c.youtube_id}
                        onClick={() => onChannelClick(c.youtube_id)}
                        className="flex items-center gap-3 p-2 rounded-lg hover:bg-shade-27 transition-colors text-left"
                      >
                        {c.thumbnail_url ? (
                          <img src={c.thumbnail_url} alt="" className="w-10 h-10 rounded-full flex-shrink-0 object-cover" />
                        ) : (
                          <div className="w-10 h-10 rounded-full flex-shrink-0 bg-shade-27" />
                        )}
                        <span className="text-sm text-white truncate">{c.title}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Videos section — paginated (infinite scroll) */}
              {videos.length > 0 && (
                <VideoRow
                  progressById={progressById}
                  group={{ name: t('Videos'), icon: '', sort_order: 0, videos }}
                  onChannelClick={onChannelClick}
                  sort={sort}
                  watchLaterIds={watchLaterIds}
                  onToggleWatchLater={onToggleWatchLater}
                  onDownload={onDownload}
                  downloadIds={downloadIds}
                  onHideChannel={onHideChannel}
                  totalCount={videosTotal}
                  onLoadMore={loadMore}
                  hasMore={videos.length < videosTotal}
                />
              )}
            </>
          )}
        </div>
      ) : (
        <div role="tabpanel" aria-labelledby={ytTabId}>
          {ytLoading && ytVideos.length === 0 && ytChannels.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-64 gap-3 text-shade-aa">
              <p className="text-sm animate-pulse">{t('Searching YouTube…')}</p>
            </div>
          ) : ytError && ytVideos.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-64 gap-3 text-shade-aa">
              <p className="text-sm">{t('Couldn’t search YouTube right now.')}</p>
              <button
                type="button"
                onClick={() => setYtRetrySeq((n) => n + 1)}
                className="px-4 py-1.5 rounded-full bg-shade-27 hover:bg-shade-3a text-xs font-medium text-white transition-colors cursor-pointer"
              >
                {t('Retry')}
              </button>
            </div>
          ) : ytEmpty ? (
            <div className="flex flex-col items-center justify-center h-64 gap-2 text-shade-aa">
              <p className="text-sm">{t('No results for “{q}”', { q: trimmed })}</p>
              <p className="text-xs text-shade-99">{t('Try fewer or different words.')}</p>
            </div>
          ) : (
            <>
              {ytChannels.length > 0 && (
                <section className="mb-8">
                  <h2 className="text-lg font-semibold text-white mb-3">{t('Channels')}</h2>
                  <div className="flex flex-col gap-1">
                    {ytChannels.map((c) => {
                      const adding = addingChannelIds.has(c.youtube_id)
                      const meta = [c.handle, c.subscriber_text].filter(Boolean).join(' · ')
                      return (
                        <div
                          key={c.youtube_id}
                          className="flex items-center gap-3 p-2 rounded-lg hover:bg-shade-27 transition-colors"
                        >
                          {c.in_feed ? (
                            <button
                              type="button"
                              onClick={() => onChannelClick(c.youtube_id)}
                              className="flex items-center gap-3 flex-1 min-w-0 text-left cursor-pointer"
                            >
                              {c.thumbnail_url ? (
                                <img src={c.thumbnail_url} alt="" className="w-10 h-10 rounded-full flex-shrink-0 object-cover" />
                              ) : (
                                <div className="w-10 h-10 rounded-full flex-shrink-0 bg-shade-27" />
                              )}
                              <div className="min-w-0">
                                <div className="text-sm text-white truncate">{c.title}</div>
                                {meta && <div className="text-xs text-shade-99 truncate">{meta}</div>}
                              </div>
                            </button>
                          ) : (
                            <a
                              href={`https://www.youtube.com/channel/${c.youtube_id}#ytfeed-web`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="flex items-center gap-3 flex-1 min-w-0 text-left"
                            >
                              {c.thumbnail_url ? (
                                <img src={c.thumbnail_url} alt="" className="w-10 h-10 rounded-full flex-shrink-0 object-cover" />
                              ) : (
                                <div className="w-10 h-10 rounded-full flex-shrink-0 bg-shade-27" />
                              )}
                              <div className="min-w-0">
                                <div className="text-sm text-white truncate">{c.title}</div>
                                {meta && <div className="text-xs text-shade-99 truncate">{meta}</div>}
                              </div>
                            </a>
                          )}
                          {c.in_feed ? (
                            <span className="text-xs text-shade-99 px-2.5 py-1 rounded-full bg-shade-27 flex-shrink-0">
                              {t('In My Feed')}
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={adding}
                              onClick={() => void addYouTubeChannel(c.youtube_id)}
                              className="px-3 py-1 rounded-full bg-white text-black text-xs font-medium hover:bg-shade-dd disabled:opacity-50 flex-shrink-0 cursor-pointer transition-colors"
                            >
                              {adding ? t('Adding…') : t('Add')}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </section>
              )}

              {ytVideos.length > 0 && (
                <VideoRow
                  progressById={progressById}
                  group={{ name: t('Videos'), icon: '', sort_order: 0, videos: ytVideos }}
                  onChannelClick={onChannelClick}
                  sort={sort}
                  watchLaterIds={watchLaterIds}
                  onToggleWatchLater={onToggleWatchLater}
                  onDownload={onDownload}
                  downloadIds={downloadIds}
                  onHideChannel={onHideChannel}
                  onLoadMore={loadMoreYouTube}
                  hasMore={!!ytContinuation}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
