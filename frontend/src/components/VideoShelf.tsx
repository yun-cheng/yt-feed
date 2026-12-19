/**
 * Netflix-style horizontal scrollable video shelf.
 * Shared by the Tab Manager (Watch Later + pinned playlists) and the Playlists
 * page's Rows view so both surfaces feel identical.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { VideoItem } from '../App'
import { formatTime } from '../lib/time'
import { t } from '../lib/i18n'

export type ShelfProgress = {
  position_seconds: number
  duration_seconds?: number
  watched: boolean
}

type Props = {
  title: string
  icon?: ReactNode
  badge?: ReactNode
  count?: number
  videos: VideoItem[]
  loading?: boolean
  emptyLabel?: string
  progressById?: Map<string, ShelfProgress>
  headerRight?: ReactNode
  onTitleClick?: () => void
  onViewAll?: () => void
  onOpenVideo: (video: VideoItem, background: boolean) => void
  onRemoveVideo?: (videoId: string) => void
  removeVideoLabel?: string
  testId?: string
  cardTestId?: string
  className?: string
}

export default function VideoShelf({
  title,
  icon,
  badge,
  count,
  videos,
  loading = false,
  emptyLabel,
  progressById,
  headerRight,
  onTitleClick,
  onViewAll,
  onOpenVideo,
  onRemoveVideo,
  removeVideoLabel,
  testId,
  cardTestId = 'shelf-card',
  className = '',
}: Props) {
  const railRef = useRef<HTMLDivElement>(null)
  const [canLeft, setCanLeft] = useState(false)
  const [canRight, setCanRight] = useState(false)

  const syncScrollState = useCallback(() => {
    const el = railRef.current
    if (!el) return
    setCanLeft(el.scrollLeft > 4)
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4)
  }, [])

  useEffect(() => {
    syncScrollState()
    const el = railRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncScrollState)
    ro.observe(el)
    return () => ro.disconnect()
  }, [videos.length, syncScrollState])

  const scrollByPage = (dir: -1 | 1) => {
    const el = railRef.current
    if (!el) return
    const delta = Math.max(300, Math.round(el.clientWidth * 0.8))
    el.scrollBy({ left: dir * delta, behavior: 'smooth' })
  }

  const displayCount = count ?? videos.length

  return (
    <section aria-label={title} className={className} data-testid={testId}>
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          {icon}
          {onTitleClick ? (
            <button
              type="button"
              onClick={onTitleClick}
              className="text-base font-semibold text-white hover:text-blue-400 transition-colors truncate text-left"
            >
              {title}
            </button>
          ) : (
            <h2 className="text-base font-semibold text-white truncate">{title}</h2>
          )}
          <span className="text-xs bg-shade-27 text-shade-aa rounded-full px-2 py-0.5 font-medium tabular-nums shrink-0">
            {displayCount}
          </span>
          {badge}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {onViewAll && (
            <button
              type="button"
              onClick={onViewAll}
              className="inline-flex items-center gap-1 text-xs font-medium text-shade-aa hover:text-white transition-colors"
            >
              <span>{t('View all')}</span>
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 18l6-6-6-6" />
              </svg>
            </button>
          )}
          {headerRight}
        </div>
      </div>

      {loading && videos.length === 0 ? (
        <div className="flex gap-4 overflow-hidden py-1">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="w-[250px] sm:w-[285px] shrink-0">
              <div className="aspect-video w-full rounded-xl bg-shade-27/60 animate-pulse" />
              <div className="mt-2 h-3.5 w-3/4 rounded bg-shade-27/60 animate-pulse" />
            </div>
          ))}
        </div>
      ) : videos.length === 0 ? (
        emptyLabel ? <p className="text-xs text-shade-99 py-2">{emptyLabel}</p> : null
      ) : (
        <div className="relative group/rail">
          {canLeft && (
            <div className="pointer-events-none absolute inset-y-0 left-0 z-20 flex items-center bg-gradient-to-r from-shade-0f via-shade-0f/75 to-transparent pr-6 pl-1">
              <button
                type="button"
                onClick={() => scrollByPage(-1)}
                aria-label={t('Scroll left')}
                className="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full bg-shade-1e/95 text-white shadow-lg ring-1 ring-white/15 hover:bg-shade-30 transition-all hoverable:opacity-0 hoverable:group-hover/rail:opacity-100 hoverable:focus:opacity-100"
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 18l-6-6 6-6" />
                </svg>
              </button>
            </div>
          )}

          <div
            ref={railRef}
            onScroll={syncScrollState}
            className="flex gap-4 overflow-x-auto no-scrollbar scroll-smooth snap-x snap-mandatory py-2 -my-2 px-0.5"
          >
            {videos.map((video) => {
              const prog = progressById?.get(video.youtube_id)
              const dur = prog?.duration_seconds || video.duration_seconds
              const ratio = prog?.watched
                ? 1
                : prog && dur > 0
                  ? Math.min(1, Math.max(0, prog.position_seconds / dur))
                  : 0
              const thumb = video.thumbnail_url?.replace('hqdefault', 'mqdefault')
                || `https://i.ytimg.com/vi/${video.youtube_id}/mqdefault.jpg`
              return (
                <div
                  key={video.youtube_id}
                  data-testid={cardTestId}
                  className="group/wl relative w-[250px] sm:w-[285px] shrink-0 snap-start transition-transform duration-200 hover:scale-[1.03]"
                >
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={(e) => onOpenVideo(video, e.metaKey || e.ctrlKey || e.shiftKey)}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault()
                        onOpenVideo(video, true)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onOpenVideo(video, false)
                      }
                    }}
                    className="block w-full text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 rounded-xl"
                  >
                    <div
                      data-theme="dark"
                      className="relative aspect-video w-full overflow-hidden rounded-xl bg-black ring-1 ring-white/10 group-hover/wl:ring-white/30 transition-all"
                    >
                      <img
                        src={thumb}
                        alt=""
                        loading="lazy"
                        draggable={false}
                        className="h-full w-full object-cover"
                      />
                      {video.duration_seconds > 0 && (
                        <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-medium text-white tabular-nums">
                          {formatTime(video.duration_seconds)}
                        </span>
                      )}
                      {ratio > 0 && (
                        <div className="absolute inset-x-0 bottom-0 h-1 bg-black/60">
                          <div className="h-full bg-red-600" style={{ width: `${ratio * 100}%` }} />
                        </div>
                      )}
                    </div>
                    <p className="mt-2 line-clamp-2 text-sm font-medium leading-snug text-white group-hover/wl:text-blue-400 transition-colors">
                      {video.title}
                    </p>
                    {video.channel_name && (
                      <p className="mt-0.5 truncate text-xs text-shade-aa">
                        {video.channel_name}
                      </p>
                    )}
                  </div>

                  {onRemoveVideo && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        onRemoveVideo(video.youtube_id)
                      }}
                      aria-label={removeVideoLabel || t('Remove')}
                      title={removeVideoLabel || t('Remove')}
                      className="absolute top-2 right-2 z-10 flex h-7 w-7 items-center justify-center rounded-full bg-black/75 text-white hover:bg-black transition-opacity hoverable:opacity-0 hoverable:group-hover/wl:opacity-100 hoverable:focus:opacity-100"
                    >
                      <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                        <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                      </svg>
                    </button>
                  )}
                </div>
              )
            })}
          </div>

          {canRight && (
            <div className="pointer-events-none absolute inset-y-0 right-0 z-20 flex items-center bg-gradient-to-l from-shade-0f via-shade-0f/75 to-transparent pl-6 pr-1">
              <button
                type="button"
                onClick={() => scrollByPage(1)}
                aria-label={t('Scroll right')}
                className="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full bg-shade-1e/95 text-white shadow-lg ring-1 ring-white/15 hover:bg-shade-30 transition-all hoverable:opacity-0 hoverable:group-hover/rail:opacity-100 hoverable:focus:opacity-100"
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 18l6-6-6-6" />
                </svg>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
