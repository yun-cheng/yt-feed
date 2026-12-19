import VideoRow from './VideoRow'
import type { VideoItem, WatchProgress } from '../App'
import { sortVideos } from '../App'
import { t, tn } from '../lib/i18n'
import { timeAgo } from '../lib/time'

type Props = {
  videos: VideoItem[]
  totalCount: number
  syncedAt: string | null
  syncing: boolean
  waitingForExtension: boolean
  error: string | null
  onSync: () => void
  query?: string
  sort: string
  onChannelClick: (channelId: string) => void
  watchLaterIds: Set<string>
  onToggleWatchLater: (video: VideoItem) => void
  onDownload: (video: VideoItem) => void
  downloadIds: Set<string>
  progressById?: Map<string, WatchProgress>
}

export default function LikedPage({
  videos,
  totalCount,
  syncedAt,
  syncing,
  waitingForExtension,
  error,
  onSync,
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

  const syncButton = (label: string) => (
    <button
      type="button"
      onClick={onSync}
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
          <path strokeLinecap="round" strokeLinejoin="round" d="M14 9V5a3 3 0 00-3-3l-4 9v11h11.28a2 2 0 002-1.7l1.38-9a2 2 0 00-2-2.3H14zM7 22H4a2 2 0 01-2-2v-7a2 2 0 012-2h3" />
        </svg>
        <p className="text-sm text-white font-medium">{t('No liked videos yet.')}</p>
        <p className="text-xs text-shade-99 max-w-md">
          {t('Like videos while watching, or sync your Liked videos playlist from YouTube with the Chrome extension.')}
        </p>
        <div className="flex items-center gap-3 mt-1">
          {syncButton(t('Sync with YouTube'))}
        </div>
        {error && (
          <p role="alert" className="text-xs text-red-400 mt-1 max-w-md">
            {error}
          </p>
        )}
      </div>
    )
  }

  const ordered = sortVideos(videos, sort)

  return (
    <div className="px-6 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex items-baseline gap-2">
          <h2 className="text-lg font-semibold text-white">{t('Liked')}</h2>
          <span className="text-xs text-shade-99">
            {tn(ordered.length, '{n} video', '{n} videos')}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {syncedLabel && <span className="text-xs text-shade-99">{syncedLabel}</span>}
          {syncButton(t('Sync with YouTube'))}
        </div>
      </div>

      {error && (
        <p role="alert" className="text-xs text-red-400 mb-3">
          {error}
        </p>
      )}

      {ordered.length === 0 ? (
        <div className="flex items-center justify-center h-32 text-shade-99 text-sm">
          {query.trim()
            ? t('Nothing liked matches “{q}” with the current filters.', { q: query.trim() })
            : t('No liked videos match the current filters.')}
        </div>
      ) : (
        <VideoRow
          group={{ name: '', icon: '', sort_order: 0, videos: ordered }}
          progressById={progressById}
          onChannelClick={onChannelClick}
          sort={sort}
          watchLaterIds={watchLaterIds}
          onToggleWatchLater={onToggleWatchLater}
          onDownload={onDownload}
          downloadIds={downloadIds}
        />
      )}
    </div>
  )
}
