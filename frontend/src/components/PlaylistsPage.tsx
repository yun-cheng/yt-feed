import { useCallback, useEffect, useRef, useState } from 'react'
import ImportPlaylistDialog from './ImportPlaylistDialog'
import VideoShelf, { type ShelfProgress } from './VideoShelf'
import type { VideoItem, WatchProgress } from '../App'
import { apiFetch } from '../lib/api'
import { savePref } from '../lib/prefs'
import {
  TAB_MANAGER_PLAYLISTS_CHANGED,
  loadTabManagerPlaylists,
  removeTabManagerPlaylist,
  toggleTabManagerPlaylist,
} from '../lib/tabManagerPlaylists'
import { t, tn } from '../lib/i18n'

export type PlaylistSummary = {
  id: number
  name: string
  item_count: number
  thumbnail_url: string
  // The YouTube playlist this was imported from — empty for one made here.
  youtube_id?: string
  synced_at?: string | null
}

type ViewMode = 'grid' | 'rows'
const VIEW_PREF_KEY = 'ytfeed:playlists-view' as const

function loadViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_PREF_KEY) === 'rows' ? 'rows' : 'grid'
  } catch {
    return 'grid'
  }
}

type Props = {
  playlists: PlaylistSummary[]
  onOpen: (id: number) => void
  onDelete: (id: number) => void
  progressById?: Map<string, WatchProgress>
}

/** The little YouTube glyph that marks an imported playlist. */
function linkedBadge() {
  return (
    <span
      title={t('Imported from YouTube')}
      className="inline-flex flex-shrink-0 items-center rounded bg-black/80 px-1 py-0.5 text-tint-f00"
    >
      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M21.6 7.2a2.5 2.5 0 0 0-1.8-1.8C18.2 5 12 5 12 5s-6.2 0-7.8.4A2.5 2.5 0 0 0 2.4 7.2 26 26 0 0 0 2 12a26 26 0 0 0 .4 4.8 2.5 2.5 0 0 0 1.8 1.8C5.8 19 12 19 12 19s6.2 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8A26 26 0 0 0 22 12a26 26 0 0 0-.4-4.8ZM10 15V9l5.2 3L10 15Z" />
      </svg>
    </span>
  )
}

function importButton(onImport: () => void) {
  return (
    <button
      type="button"
      onClick={onImport}
      className="flex items-center gap-1.5 rounded-full bg-shade-27 px-3 py-1.5 text-sm text-white transition-colors hover:bg-shade-3a"
    >
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v11m0 0-4-4m4 4 4-4M4 19h16" />
      </svg>
      {t('Import from YouTube')}
    </button>
  )
}

function PlaylistMenu({
  inTabManager,
  hoverReveal = false,
  onToggleTabManager,
  onDelete,
}: {
  inTabManager: boolean
  hoverReveal?: boolean
  onToggleTabManager: () => void
  onDelete: () => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <div
      ref={ref}
      className="relative flex-shrink-0"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('More actions')}
        title={t('More actions')}
        className={`flex h-7 w-7 items-center justify-center rounded-full text-shade-99 hover:text-white hover:bg-white/10 transition ${
          hoverReveal && !open
            ? 'hoverable:opacity-0 hoverable:group-hover:opacity-100 hoverable:focus:opacity-100'
            : ''
        }`}
      >
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="12" cy="5" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="12" cy="19" r="2" />
        </svg>
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-40 mt-1 min-w-[210px] rounded-xl bg-shade-28 py-1.5 shadow-xl ring-1 ring-white/10"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onToggleTabManager()
              setOpen(false)
            }}
            className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-sm text-white hover:bg-white/10 transition-colors"
          >
            {inTabManager ? (
              <svg className="h-4 w-4 text-tint-3ea6ff shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            ) : (
              <svg className="h-4 w-4 text-shade-aa shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1.5" />
                <rect x="14" y="3" width="7" height="7" rx="1.5" />
                <rect x="3" y="14" width="7" height="7" rx="1.5" />
                <path strokeLinecap="round" d="M17.5 14v7M14 17.5h7" />
              </svg>
            )}
            <span>{inTabManager ? t('Remove from Tab Manager') : t('Show in Tab Manager')}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              onDelete()
            }}
            className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-sm text-tint-f2a0a0 hover:bg-white/10 transition-colors"
          >
            <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 7h12M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2m-7 0v12a1 1 0 001 1h6a1 1 0 001-1V7" />
            </svg>
            <span>{t('Delete playlist')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

export default function PlaylistsPage({ playlists, onOpen, onDelete, progressById }: Props) {
  const [importing, setImporting] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>(loadViewMode)
  const [pinnedIds, setPinnedIds] = useState<number[]>(loadTabManagerPlaylists)
  const [rowVideos, setRowVideos] = useState<Record<number, { count: number; videos: VideoItem[] }>>({})
  const [loadingRows, setLoadingRows] = useState<Set<number>>(new Set())
  const startedRowsRef = useRef<Set<number>>(new Set())
  const fetchedCountsRef = useRef<Map<number, number>>(new Map())

  const onImport = () => setImporting(true)

  const changeViewMode = (mode: ViewMode) => {
    setViewMode(mode)
    savePref(VIEW_PREF_KEY, mode)
  }

  useEffect(() => {
    const sync = () => setPinnedIds(loadTabManagerPlaylists())
    window.addEventListener(TAB_MANAGER_PLAYLISTS_CHANGED, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(TAB_MANAGER_PLAYLISTS_CHANGED, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  // In Rows view, fetch each playlist's videos once (or again when its item_count changes).
  useEffect(() => {
    if (viewMode !== 'rows') {
      setLoadingRows((prev) => (prev.size === 0 ? prev : new Set()))
      return
    }
    const toFetch = playlists.filter((p) => {
      const prevCount = fetchedCountsRef.current.get(p.id)
      if (prevCount !== undefined && prevCount !== p.item_count) {
        startedRowsRef.current.delete(p.id)
      }
      return !startedRowsRef.current.has(p.id)
    })
    if (toFetch.length === 0) return

    const controller = new AbortController()
    const { signal } = controller
    const batchIds = toFetch.map((p) => p.id)
    const finished = new Set<number>()

    for (const p of toFetch) {
      startedRowsRef.current.add(p.id)
      fetchedCountsRef.current.set(p.id, p.item_count)
    }

    setLoadingRows((prev) => {
      const next = new Set(prev)
      for (const id of batchIds) next.add(id)
      return next
    })

    for (const p of toFetch) {
      void apiFetch(`/api/playlists/${p.id}`, { quiet: true, signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => {
          if (signal.aborted || !d) return
          const vids: VideoItem[] = Array.isArray(d.videos) ? d.videos : []
          finished.add(p.id)
          setRowVideos((prev) => ({ ...prev, [p.id]: { count: p.item_count, videos: vids } }))
        })
        .catch(() => {
          startedRowsRef.current.delete(p.id)
          fetchedCountsRef.current.delete(p.id)
        })
        .finally(() => {
          if (signal.aborted) return
          setLoadingRows((prev) => {
            if (!prev.has(p.id)) return prev
            const next = new Set(prev)
            next.delete(p.id)
            return next
          })
        })
    }

    return () => {
      controller.abort()
      for (const id of batchIds) {
        if (!finished.has(id)) {
          startedRowsRef.current.delete(id)
          fetchedCountsRef.current.delete(id)
        }
      }
      setLoadingRows((prev) => {
        if (prev.size === 0) return prev
        let changed = false
        const next = new Set(prev)
        for (const id of batchIds) {
          if (next.delete(id)) changed = true
        }
        return changed ? next : prev
      })
    }
  }, [viewMode, playlists])

  const handleTogglePin = useCallback((id: number) => {
    setPinnedIds(toggleTabManagerPlaylist(id))
  }, [])

  const handleDelete = useCallback((id: number) => {
    setPinnedIds(removeTabManagerPlaylist(id))
    onDelete(id)
  }, [onDelete])

  const openVideo = useCallback((video: VideoItem) => {
    window.dispatchEvent(new CustomEvent('app:watch', { detail: video }))
  }, [])

  const shelfProgress = progressById as Map<string, ShelfProgress> | undefined
  const pinnedSet = new Set(pinnedIds)

  // Mounted from both branches below, so the empty state can import too — which
  // is exactly when you'd most want to.
  const dialog = importing ? (
    <ImportPlaylistDialog
      onClose={() => setImporting(false)}
      // App holds the list and already listens for this; re-fetching there
      // keeps one copy of "what playlists exist" rather than two that drift.
      onImported={() => window.dispatchEvent(new Event('playlists-changed'))}
    />
  ) : null

  if (playlists.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-3 text-shade-aa">
        <svg className="w-12 h-12 text-shade-99" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h10M4 18h7M15 15l5 3-5 3v-6z" />
        </svg>
        <p className="text-sm">{t('No playlists yet.')}</p>
        <p className="text-xs text-shade-99">{t('Open a video\'s ⋮ menu → Save to playlist to create one.')}</p>
        <div className="mt-1">{importButton(onImport)}</div>
        {dialog}
      </div>
    )
  }

  return (
    <div className="p-6">
      {dialog}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-shade-99">{tn(playlists.length, '{n} playlist', '{n} playlists')}</p>

        <div className="flex items-center gap-2.5">
          {/* Grid / Rows view switcher */}
          <div className="inline-flex items-center rounded-full bg-shade-27 p-0.5 text-xs" role="group" aria-label={t('View mode')}>
            <button
              type="button"
              onClick={() => changeViewMode('grid')}
              aria-pressed={viewMode === 'grid'}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium transition-colors ${
                viewMode === 'grid' ? 'bg-white text-black' : 'text-shade-aa hover:text-white'
              }`}
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1.5" />
                <rect x="14" y="3" width="7" height="7" rx="1.5" />
                <rect x="3" y="14" width="7" height="7" rx="1.5" />
                <rect x="14" y="14" width="7" height="7" rx="1.5" />
              </svg>
              <span>{t('Grid')}</span>
            </button>
            <button
              type="button"
              onClick={() => changeViewMode('rows')}
              aria-pressed={viewMode === 'rows'}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium transition-colors ${
                viewMode === 'rows' ? 'bg-white text-black' : 'text-shade-aa hover:text-white'
              }`}
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <rect x="3" y="4" width="18" height="6" rx="1.5" />
                <rect x="3" y="14" width="18" height="6" rx="1.5" />
              </svg>
              <span>{t('Rows')}</span>
            </button>
          </div>

          {importButton(onImport)}
        </div>
      </div>

      {viewMode === 'grid' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {playlists.map((p) => {
            const pinned = pinnedSet.has(p.id)
            return (
              <div key={p.id} className="group cursor-pointer" onClick={() => onOpen(p.id)}>
                <div data-theme="dark" className="relative aspect-video rounded-xl overflow-hidden bg-shade-27">
                  {p.thumbnail_url ? (
                    <img src={p.thumbnail_url} alt="" className="w-full h-full object-cover" loading="lazy" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-shade-99">
                      <svg className="w-10 h-10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h10M4 18h7M15 15l5 3-5 3v-6z" />
                      </svg>
                    </div>
                  )}
                  {pinned && (
                    <span
                      title={t('Shown in Tab Manager')}
                      className="absolute top-1.5 left-1.5 inline-flex items-center gap-1 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-medium text-tint-8ab4f8"
                    >
                      <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden="true">
                        <rect x="3" y="3" width="7" height="7" rx="1" />
                        <rect x="14" y="3" width="7" height="7" rx="1" />
                        <rect x="3" y="14" width="7" height="7" rx="1" />
                        <rect x="14" y="14" width="7" height="7" rx="1" />
                      </svg>
                      {t('Tab Manager')}
                    </span>
                  )}
                  <div className="absolute bottom-1.5 right-1.5 bg-black/80 text-white text-xs px-1.5 py-0.5 rounded flex items-center gap-1">
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor"><path d="M4 6h16M4 12h10M4 18h7" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
                    {p.item_count}
                  </div>
                </div>
                <div className="mt-2 flex items-start justify-between gap-2">
                  <h3 className="flex min-w-0 items-start gap-1.5 text-sm font-medium text-white line-clamp-2 leading-5">
                    {p.youtube_id ? linkedBadge() : null}
                    <span className="line-clamp-2">{p.name}</span>
                  </h3>
                  <PlaylistMenu
                    inTabManager={pinned}
                    hoverReveal
                    onToggleTabManager={() => handleTogglePin(p.id)}
                    onDelete={() => handleDelete(p.id)}
                  />
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="space-y-8" data-testid="playlists-rows-view">
          {playlists.map((p) => {
            const pinned = pinnedSet.has(p.id)
            const entry = rowVideos[p.id]
            const vids = entry?.videos ?? []
            const isLoading = loadingRows.has(p.id)
            return (
              <VideoShelf
                key={p.id}
                title={p.name}
                count={p.item_count}
                icon={p.youtube_id ? linkedBadge() : (
                  <svg className="w-4 h-4 text-shade-aa shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h10M4 18h7" />
                  </svg>
                )}
                badge={pinned ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-tint-3ea6ff/15 px-2 py-0.5 text-[11px] font-medium text-tint-3ea6ff ring-1 ring-tint-3ea6ff/25 shrink-0">
                    {t('Tab Manager')}
                  </span>
                ) : undefined}
                videos={vids}
                loading={isLoading}
                emptyLabel={t('This playlist is empty.')}
                progressById={shelfProgress}
                onTitleClick={() => onOpen(p.id)}
                onViewAll={() => onOpen(p.id)}
                onOpenVideo={(video) => openVideo(video)}
                headerRight={(
                  <PlaylistMenu
                    inTabManager={pinned}
                    onToggleTabManager={() => handleTogglePin(p.id)}
                    onDelete={() => handleDelete(p.id)}
                  />
                )}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
