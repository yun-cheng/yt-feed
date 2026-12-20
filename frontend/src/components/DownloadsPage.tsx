import { useState, useEffect, useRef, useCallback } from 'react'
import { apiFetch } from '../lib/api'
import VideoCard from './VideoCard'
import type { DownloadItem, VideoItem } from '../App'
import { t } from '../lib/i18n'

type Props = {
  // Already windowed and sorted by the page's control bar.
  downloads: DownloadItem[]
  // How many are on disk before that — tells "nothing downloaded yet" apart
  // from "nothing matches the window you've picked".
  totalCount: number
  // The search confined to this page ("In downloads"), already applied to
  // `downloads`; here only to say why the list came back empty.
  query?: string
  onDelete: (videoId: string) => void
  onRetry: (d: DownloadItem) => void
}

// Adapt a download record to the VideoItem shape so we can reuse VideoCard
// (cover, hover preview, controls, menu) exactly like the feed.
function toVideoItem(d: DownloadItem): VideoItem {
  return {
    youtube_id: d.youtube_id,
    title: d.title,
    channel_id: d.channel_id,
    channel_name: d.channel_name,
    channel_thumbnail: d.channel_thumbnail,
    thumbnail_url: d.thumbnail_url,
    published_at: d.published_at || d.created_at || '',
    view_count: d.view_count,
    like_count: d.like_count,
    duration_seconds: d.duration_seconds,
    score: d.score,
  }
}

export default function DownloadsPage({ downloads, totalCount, onDelete, onRetry, query = '' }: Props) {
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  // The whole downloaded file, loaded into memory as a blob URL, so the hover
  // preview seeks entirely offline — no per-jump range fetch that a lost network
  // connection would block. (Opening the video hands off to the watch page,
  // which streams the same file from the server.)
  const [blobUrls, setBlobUrls] = useState<Record<string, string>>({})
  const controllersRef = useRef<Map<string, AbortController>>(new Map())
  const ownedUrlsRef = useRef<Map<string, string>>(new Map())
  const mountedRef = useRef(true)

  const revokeBlob = useCallback((id: string) => {
    const ctrl = controllersRef.current.get(id)
    if (ctrl) {
      ctrl.abort()
      controllersRef.current.delete(id)
    }
    const existing = ownedUrlsRef.current.get(id)
    if (existing) {
      URL.revokeObjectURL(existing)
      ownedUrlsRef.current.delete(id)
    }
    setBlobUrls((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  const ensureBlob = useCallback((id: string) => {
    if (ownedUrlsRef.current.has(id) || controllersRef.current.has(id)) return
    const controller = new AbortController()
    controllersRef.current.set(id, controller)
    apiFetch(`/api/downloads/${id}/file`, { signal: controller.signal })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b) => {
        if (!mountedRef.current || controller.signal.aborted || ownedUrlsRef.current.has(id)) return
        const objectUrl = URL.createObjectURL(b)
        ownedUrlsRef.current.set(id, objectUrl)
        setBlobUrls((prev) => (prev[id] ? prev : { ...prev, [id]: objectUrl }))
      })
      .catch(() => {})
      .finally(() => {
        if (controllersRef.current.get(id) === controller) {
          controllersRef.current.delete(id)
        }
      })
  }, [])

  // Fetch the file into memory the moment a card is hovered (for the preview).
  useEffect(() => { if (hoveredId) ensureBlob(hoveredId) }, [hoveredId, ensureBlob])

  // Abort fetches and revoke Blob URLs for downloads removed from the list.
  useEffect(() => {
    const activeIds = new Set(downloads.map((d) => d.youtube_id))
    for (const [id, ctrl] of controllersRef.current.entries()) {
      if (!activeIds.has(id)) {
        ctrl.abort()
        controllersRef.current.delete(id)
      }
    }
    const removed: string[] = []
    for (const [id, url] of ownedUrlsRef.current.entries()) {
      if (!activeIds.has(id)) {
        URL.revokeObjectURL(url)
        ownedUrlsRef.current.delete(id)
        removed.push(id)
      }
    }
    if (removed.length > 0) {
      setBlobUrls((prev) => {
        let changed = false
        const next = { ...prev }
        for (const id of removed) {
          if (id in next) {
            delete next[id]
            changed = true
          }
        }
        return changed ? next : prev
      })
    }
  }, [downloads])

  // Abort all in-flight fetches and release blob URLs on unmount.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const ctrl of controllersRef.current.values()) ctrl.abort()
      controllersRef.current.clear()
      for (const url of ownedUrlsRef.current.values()) URL.revokeObjectURL(url)
      ownedUrlsRef.current.clear()
    }
  }, [])

  const handleDelete = useCallback((videoId: string) => {
    revokeBlob(videoId)
    onDelete(videoId)
  }, [revokeBlob, onDelete])

  if (totalCount === 0) {
    return (
      <div className="px-6 py-4">
        <div className="flex flex-col items-center justify-center h-64 gap-3 text-shade-aa">
          <svg className="w-12 h-12 text-shade-99" viewBox="0 0 24 24" fill="currentColor">
            <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
          </svg>
          <p className="text-sm">{t('No downloads yet.')}</p>
          <p className="text-xs text-shade-99">{t('Open a video\'s ⋮ menu and choose “Download” to save it here.')}</p>
        </div>
      </div>
    )
  }

  if (downloads.length === 0) {
    return (
      <div className="px-6 py-4">
        <div className="flex items-center justify-center h-32 text-shade-99 text-sm">
          {query.trim()
            ? t('No download matches “{q}” with the current filters.', { q: query.trim() })
            : t('No downloads match the current filters.')}
        </div>
      </div>
    )
  }

  return (
    <div className="px-6 py-4">
      <h1 className="text-xl font-semibold text-white mb-4">{t('Downloads')}</h1>
      <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(360px,1fr))] gap-x-4 gap-y-6">
        {downloads.map((d) =>
          d.status === 'ready' ? (
            // Reuse the feed card. Clicking opens the watch page like anywhere
            // else — it plays this same file, and brings the title, description
            // and transcript with it. Menu offers "remove".
            <VideoCard
              key={d.youtube_id}
              video={toVideoItem(d)}
              isHovered={hoveredId === d.youtube_id}
              onHover={setHoveredId}
              onChannelClick={(id) => window.open(`https://www.youtube.com/channel/${id}`, '_blank')}
              onRemoveDownload={() => handleDelete(d.youtube_id)}
              localOnly
              localSrc={blobUrls[d.youtube_id]}
            />
          ) : (
            // Still downloading / failed — a lightweight status card (no preview yet).
            <div key={d.youtube_id} className="group">
              <div data-theme="dark" className="relative aspect-video rounded-xl overflow-hidden bg-shade-27">
                {d.thumbnail_url && (
                  <img src={d.thumbnail_url.replace('hqdefault', 'mqdefault')} alt={d.title} className="w-full h-full object-cover opacity-50" loading="lazy" />
                )}
                {d.status === 'downloading' ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/60 text-white">
                    <div className="w-8 h-8 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    <span className="text-xs">{t('Downloading…')}</span>
                  </div>
                ) : (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 text-white">
                    <span className="text-xs text-red-400">{t('Download failed')}</span>
                    <button
                      className="text-xs px-3 py-1 rounded-full bg-white/15 hover:bg-white/25 transition-colors"
                      onClick={() => onRetry(d)}
                    >
                      {t('Retry')}
                    </button>
                  </div>
                )}
              </div>
              <div className="flex gap-3 mt-2">
                <div className="flex-1 min-w-0">
                  <h3 className="text-sm font-medium text-white line-clamp-2 leading-5">{d.title}</h3>
                  <p className="text-xs text-shade-aa mt-0.5">{d.channel_name || t('Unknown')}</p>
                  <p className="text-xs text-shade-99 mt-0.5">{d.status === 'downloading' ? t('Downloading…') : t('Download failed')}</p>
                </div>
                <button
                  className="flex-shrink-0 p-1.5 -mr-1 self-start rounded-full text-shade-aa hover:bg-white/10 hover:text-white transition-colors"
                  onClick={() => handleDelete(d.youtube_id)}
                  title={t('Remove download')}
                  aria-label={t('Remove download')}
                >
                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 7h12M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2m-7 0v12a1 1 0 001 1h6a1 1 0 001-1V7"/>
                  </svg>
                </button>
              </div>
            </div>
          )
        )}
      </div>
    </div>
  )
}
