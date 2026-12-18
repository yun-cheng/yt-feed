import VideoRow from './VideoRow'
import type { VideoItem, WatchProgress } from '../App'
import { sortVideos } from '../App'
import { t, tn } from '../lib/i18n'
import { timeAgo } from '../lib/time'

type Props = {
  // Already filtered by Shorts/Videos mode, time window, watch status,
  // summarised, length and scoped search.
  videos: VideoItem[]
  // Total synced items before filters — distinguishes "never synced" from
  // "nothing matches current filters".
  totalCount: number
  syncedAt: string | null
  syncing: boolean
  waitingForExtension: boolean
  error: string | null
  onRefresh: () => void
  query?: string
  sort: string
  onChannelClick: (channelId: string) => void
  watchLaterIds: Set<string>
  onToggleWatchLater: (video: VideoItem) => void
  onDownload: (video: VideoItem) => void
  downloadIds: Set<string>
  progressById?: Map<string, WatchProgress>
}

export default function YouTubeHomePage({
  videos,
  totalCount,
  syncedAt,
  syncing,
  waitingForExtension,
  error,
  onRefresh,
  query = '',
  sort,
  onChannelClick,
  watchLaterIds,
  onToggleWatchLater,
  onDownload,
  downloadIds,
  progressById,
}: Props) {
  const syncedLabel = syncedAt ? t('Synced {when}', { when: timeAgo(syncedAt) }) : null

  const refreshButton = (label: string) => (
    <button
      type="button"
      onClick={onRefresh}
      disabled={syncing}
      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full bg-shade-27 text-white hover:bg-shade-3a disabled:opacity-60 disabled:cursor-default transition-colors"
    >
      <svg
        className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`}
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
      <span>{syncing ? (waitingForExtension ? t('Waiting for Chrome extension…') : t('Syncing…')) : label}</span>
    </button>
  )

  if (totalCount === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[18rem] px-6 text-center gap-3 text-shade-aa">
        <svg className="w-12 h-12 text-shade-99" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 10.5L12 3l9 7.5M5 9.5V19a1.5 1.5 0 001.5 1.5h11A1.5 1.5 0 0019 19V9.5"/>
          <path fill="currentColor" stroke="none" d="M10.2 11.4v5.2l4.5-2.6-4.5-2.6z"/>
        </svg>
        <p className="text-sm text-white font-medium">{t('No YouTube Home feed synced yet.')}</p>
        <p className="text-xs text-shade-99 max-w-md">
          {t('Keep Chrome open with the YT Feed companion extension to pull your signed-in YouTube homepage recommendations here.')}
        </p>
        <div className="flex items-center gap-3 mt-1">
          {refreshButton(t('Sync now'))}
          <a
            href="https://www.youtube.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-tint-3ea6ff hover:underline"
          >
            {t('Open YouTube')}
          </a>
        </div>
        {error && (
          <p role="alert" className="text-xs text-red-400 mt-1 max-w-md">
            {error}
          </p>
        )}
      </div>
    )
  }

  // 'recent' preserves YouTube's homepage recommendation order.
  const ordered = sortVideos(videos, sort)

  return (
    <div className="px-6 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex items-baseline gap-2">
          <h2 className="text-lg font-semibold text-white">{t('YouTube Home')}</h2>
          <span className="text-xs text-shade-99">
            {tn(ordered.length, '{n} video', '{n} videos')}
          </span>
        </div>
        <div className="flex items-center gap-2.5">
          {syncedLabel && <span className="text-xs text-shade-99">{syncedLabel}</span>}
          {refreshButton(t('Refresh'))}
        </div>
      </div>

      {error && (
        <p role="alert" className="text-xs text-red-400 mb-4">
          {error}
        </p>
      )}

      {videos.length === 0 ? (
        <div className="flex items-center justify-center h-32 text-shade-99 text-sm">
          {query.trim()
            ? t('Nothing in YouTube Home matches “{q}” with the current filters.', { q: query.trim() })
            : t('No YouTube Home videos match the current filters.')}
        </div>
      ) : (
        <VideoRow
          key="youtubehome"
          group={{ name: '', icon: '', sort_order: 0, videos: ordered }}
          onChannelClick={onChannelClick}
          sort={sort}
          watchLaterIds={watchLaterIds}
          onToggleWatchLater={onToggleWatchLater}
          onDownload={onDownload}
          downloadIds={downloadIds}
          progressById={progressById}
        />
      )}
    </div>
  )
}
