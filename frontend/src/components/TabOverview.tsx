/**
 * Every tab at a glance, in the Mac app (desktop/main.js shows this page over
 * a window's tabs, from the strip's grid button or ⇧⌘\). One section per
 * window, the one you're in first; each tab a card. A video's tab is its
 * card from the feed, any other a picture of its page as you last saw it.
 * A click on a card goes to that tab, in whichever window it is; Esc, or a
 * click beside the cards, goes back to the tab you were in.
 *
 * Like Toby's collections, the windows are where tabs live: drag a card to
 * put it elsewhere in its window, into another window's section, or onto
 * "New window" for a window of its own. Closing one leaves you here.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import VideoCard from './VideoCard'
import VideoShelf, { type ShelfProgress } from './VideoShelf'
import type { VideoItem } from '../App'
import { apiFetch } from '../lib/api'
import {
  TAB_MANAGER_PLAYLISTS_CHANGED,
  loadTabManagerPlaylists,
  removeTabManagerPlaylist,
} from '../lib/tabManagerPlaylists'
import { t } from '../lib/i18n'
import { useDocumentTitle, TITLE_RANK } from '../lib/title'

type PinnedPlaylistRow = { id: number; name: string; videos: VideoItem[] }

export type OverviewTab = {
  id: number
  title: string
  path: string
  icon: string
  shot: string
  active: boolean
  audible: boolean
  loaded: boolean
}
export type OverviewWindow = { id: number; current: boolean; tabs: OverviewTab[] }

export interface TabOverviewApi {
  list(): Promise<{ windows: OverviewWindow[] }>
  select(id: number): Promise<void>
  close(id: number): Promise<void>
  hide(): Promise<void>
  /** Open an app path (e.g. /watch/:id) in a tab, or jump to an existing tab on it. */
  open?(path: string, opts?: { background?: boolean }): Promise<void>
  /** Before the tab now at `index` in window `windowId`, or a new window (null). */
  move(id: number, windowId: number | null, index: number): Promise<void>
  onChange(cb: () => void): () => void
}

/** Where a dragged card would go: before the tab at `index` in a window, or
 *  into a new window. */
export type DropAt = { windowId: number; index: number } | { windowId: null; index: 0 }

/** Read off the page under the pointer: a card (before or after it, by which
 *  half), a window's section beside its cards (its end), or "New window". */
export function dropTarget(el: Element | null, x: number): DropAt | null {
  if (!el) return null
  if (el.closest('[data-new-window]')) return { windowId: null, index: 0 }
  const section = el.closest<HTMLElement>('[data-window-id]')
  if (!section) return null
  const windowId = Number(section.dataset.windowId)
  const card = el.closest<HTMLElement>('[data-testid="tab-card"]')
  if (card) {
    const r = card.getBoundingClientRect()
    const index = Number(card.dataset.index)
    return { windowId, index: x > r.left + r.width / 2 ? index + 1 : index }
  }
  return { windowId, index: Number(section.dataset.count) }
}

/** A key for every card, by window: the one you're in on the number row,
 *  the next on QWERTY's top row, then the rows under it. Pressed on its own
 *  in the overview, it goes to that tab. */
const KEY_ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm']

export function tabKeys(windows: { tabs: { id: number }[] }[]): Map<number, string> {
  const keys = new Map<number, string>()
  windows.forEach((w, n) => {
    const row = KEY_ROWS[n]
    if (!row) return
    w.tabs.forEach((tab, i) => { if (i < row.length) keys.set(tab.id, row[i]) })
  })
  return keys
}

// Past this far, a press is a drag rather than a click.
const DRAG_START = 6

export function tabOverviewApi(): TabOverviewApi | null {
  const app = (window as unknown as { ytfeedApp?: { tabOverview?: TabOverviewApi } }).ytfeedApp
  return app?.tabOverview ?? null
}

const SUFFIX = / - [^-]+$/
/** A tab's title without the app's name after it ("Video - My Feed"). */
export function shortTitle(title: string) {
  const app = t('My Feed')
  if (title === app) return app
  return title.endsWith(` - ${app}`) ? title.slice(0, -(app.length + 3)) : title.replace(SUFFIX, '') || title
}

/** The video a tab is watching, if it's a watch page. */
export function watchedVideo(path: string): string | null {
  const m = /^\/watch\/([A-Za-z0-9_-]{11})$/.exec(path)
  return m ? m[1] : null
}

// Videos looked up once per page, whatever the tabs do.
const videoCache = new Map<string, Promise<VideoItem | null>>()
function videoFor(id: string) {
  let p = videoCache.get(id)
  if (!p) {
    p = apiFetch(`/api/feed/video/${id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d?.youtube_id ? (d as VideoItem) : null))
      .catch(() => null)
    videoCache.set(id, p)
  }
  return p
}

export default function TabOverview({ api = tabOverviewApi() }: { api?: TabOverviewApi | null }) {
  const [windows, setWindows] = useState<OverviewWindow[]>([])
  const [videos, setVideos] = useState<Record<string, VideoItem | null>>({})
  const [watchLater, setWatchLater] = useState<VideoItem[]>([])
  const [pinnedPlaylists, setPinnedPlaylists] = useState<PinnedPlaylistRow[]>([])
  const [progressById, setProgressById] = useState<Map<string, ShelfProgress>>(new Map())
  useDocumentTitle(t('All Tabs'), TITLE_RANK.page)

  const loadShelves = useCallback(() => {
    void apiFetch('/api/watch-later', { quiet: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (Array.isArray(d)) setWatchLater(d as VideoItem[]) })
      .catch(() => {})
    void apiFetch('/api/history', { quiet: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!Array.isArray(d)) return
        const next = new Map<string, ShelfProgress>()
        for (const h of d) {
          if (h && typeof h.youtube_id === 'string') {
            next.set(h.youtube_id, {
              position_seconds: Number(h.position_seconds) || 0,
              duration_seconds: Number(h.duration_seconds) || 0,
              watched: Boolean(h.watched),
            })
          }
        }
        setProgressById(next)
      })
      .catch(() => {})

    const ids = loadTabManagerPlaylists()
    if (ids.length === 0) {
      setPinnedPlaylists([])
      return
    }
    void Promise.all(
      ids.map(async (id): Promise<PinnedPlaylistRow | null> => {
        try {
          const r = await apiFetch(`/api/playlists/${id}`, { quiet: true })
          if (r.status === 404) {
            removeTabManagerPlaylist(id)
            return null
          }
          if (!r.ok) return null
          const d = await r.json()
          if (!d || typeof d.name !== 'string' || !Array.isArray(d.videos)) return null
          return { id, name: d.name, videos: d.videos as VideoItem[] }
        } catch {
          return null
        }
      }),
    ).then((rows) => {
      setPinnedPlaylists(rows.filter((r): r is PinnedPlaylistRow => r !== null))
    })
  }, [])

  const load = useCallback(() => {
    if (api) void api.list().then((d) => setWindows(d.windows))
    loadShelves()
  }, [api, loadShelves])

  useEffect(() => {
    const sync = () => loadShelves()
    window.addEventListener(TAB_MANAGER_PLAYLISTS_CHANGED, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(TAB_MANAGER_PLAYLISTS_CHANGED, sync)
      window.removeEventListener('storage', sync)
    }
  }, [loadShelves])

  const removeWatchLater = useCallback((videoId: string) => {
    setWatchLater((prev) => prev.filter((v) => v.youtube_id !== videoId))
    void apiFetch(`/api/watch-later/${videoId}`, { method: 'DELETE', quiet: true }).catch(() => {})
  }, [])

  const unpinPlaylist = useCallback((playlistId: number) => {
    removeTabManagerPlaylist(playlistId)
    setPinnedPlaylists((prev) => prev.filter((p) => p.id !== playlistId))
  }, [])

  const openPath = useCallback((path: string, background = false) => {
    if (api?.open) {
      void api.open(path, { background })
    } else if (!background) {
      window.location.assign(path)
    }
  }, [api])

  useEffect(() => {
    load()
    return api?.onChange(load)
  }, [api, load])

  // The videos the tabs are watching, for their cards.
  useEffect(() => {
    const ids = new Set(windows.flatMap((w) => w.tabs.map((tab) => watchedVideo(tab.path)).filter(Boolean) as string[]))
    for (const id of ids) {
      if (id in videos) continue
      void videoFor(id).then((v) => setVideos((m) => (id in m ? m : { ...m, [id]: v })))
    }
  }, [windows, videos])

  const keys = tabKeys(windows)
  useEffect(() => {
    const byKey = new Map([...tabKeys(windows)].map(([id, key]) => [key, id]))
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { void api?.hide(); return }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      const id = byKey.get(e.key.toLowerCase())
      if (id === undefined) return
      e.preventDefault()
      void api?.select(id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [api, windows])

  const select = (id: number) => void api?.select(id)
  const close = (id: number) => void api?.close(id)

  // A card being dragged: which, from where, how far; and where it would go.
  const [drag, setDrag] = useState<{ id: number; windowId: number; dx: number; dy: number } | null>(null)
  const [drop, setDrop] = useState<DropAt | null>(null)
  const press = useRef<{ id: number; windowId: number; x: number; y: number; el: HTMLElement; moving: boolean } | null>(null)
  const dragged = useRef(false)

  const onPointerDown = (e: React.PointerEvent<HTMLElement>, id: number, windowId: number) => {
    if (e.button !== 0 || (e.target as Element).closest('button')) return
    press.current = { id, windowId, x: e.clientX, y: e.clientY, el: e.currentTarget, moving: false }
  }
  useEffect(() => {
    const move = (e: PointerEvent) => {
      const p = press.current
      if (!p) return
      const dx = e.clientX - p.x
      const dy = e.clientY - p.y
      if (!p.moving && Math.hypot(dx, dy) < DRAG_START) return
      if (!p.moving) {
        p.moving = true
        try { p.el.setPointerCapture(e.pointerId) } catch { /* gone */ }
      }
      setDrag({ id: p.id, windowId: p.windowId, dx, dy })
      // The card itself lets the pointer through while it's dragged (see TabCard).
      setDrop(dropTarget(document.elementFromPoint(e.clientX, e.clientY), e.clientX))
    }
    const up = () => {
      const p = press.current
      press.current = null
      if (!p || !p.moving) return
      dragged.current = true
      setDrag(null)
      setDrop((at) => {
        if (at && api) void api.move(p.id, at.windowId, at.index)
        return null
      })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [api])
  // The click that ends a drag isn't one on the card.
  const swallowDragClick = (e: React.MouseEvent) => {
    if (!dragged.current) return
    dragged.current = false
    e.stopPropagation()
    e.preventDefault()
  }

  const many = windows.length > 1
  const draggingFrom = drag && windows.find((w) => w.id === drag.windowId)
  const unwatchedLater = watchLater.filter((v) => !progressById.get(v.youtube_id)?.watched)

  return (
    <div
      className="min-h-screen bg-shade-0f text-white px-6 py-5"
      onClick={(e) => { if (e.target === e.currentTarget) void api?.hide() }}
      data-testid="tab-overview"
    >
      {windows.map((w, n) => (
        <section
          key={w.id}
          className={`mb-8 rounded-2xl -mx-3 px-3 py-2 ${drop && drop.windowId === w.id && drag ? 'bg-shade-16' : ''}`}
          aria-label={w.current ? t('This window') : t('Window {n}', { n: n + 1 })}
          data-window-id={w.id}
          data-count={w.tabs.length}
        >
          {many && (
            <h2 className="text-sm font-medium text-shade-aa mb-3">
              {w.current ? t('This window') : t('Window {n}', { n: n + 1 })}
            </h2>
          )}
          <div className="grid gap-x-4 gap-y-6 grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(300px,1fr))]">
            {w.tabs.map((tab, i) => {
              const id = watchedVideo(tab.path)
              const video = id ? videos[id] : null
              const mark = drag && drop && drop.windowId === w.id && drag.id !== tab.id
                ? (drop.index === i ? 'before' : drop.index === i + 1 && i === w.tabs.length - 1 ? 'after' : null)
                : null
              return (
                <TabCard
                  key={tab.id}
                  tab={tab}
                  index={i}
                  onSelect={() => select(tab.id)}
                  onClose={() => close(tab.id)}
                  onPointerDown={(e) => onPointerDown(e, tab.id, w.id)}
                  onClickCapture={swallowDragClick}
                  offset={drag && drag.id === tab.id ? { x: drag.dx, y: drag.dy } : null}
                  mark={mark}
                  shortcut={keys.get(tab.id)}
                >
                  {video ? (
                    <VideoCard
                      video={video}
                      isHovered={false}
                      onHover={() => {}}
                      onChannelClick={() => select(tab.id)}
                      onOpen={() => select(tab.id)}
                    />
                  ) : (
                    <PageCard tab={tab} onSelect={() => select(tab.id)} />
                  )}
                </TabCard>
              )
            })}
          </div>
        </section>
      ))}
      {/* Somewhere to drop a tab for a window of its own: shown while one is
          dragged that isn't its window's only tab. */}
      {drag && draggingFrom && draggingFrom.tabs.length > 1 && (
        <div
          data-new-window
          className={`h-28 rounded-2xl border-2 border-dashed flex items-center justify-center text-sm ${
            drop && drop.windowId === null ? 'border-blue-400 text-white bg-shade-16' : 'border-shade-3a text-shade-aa'
          }`}
        >
          {t('New window')}
        </div>
      )}

      {/* Netflix-style Watch Later shelf (unwatched & in-progress only) */}
      {unwatchedLater.length > 0 && (
        <VideoShelf
          title={t('Watch Later')}
          icon={(
            <svg className="w-4 h-4 text-shade-aa shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z" />
            </svg>
          )}
          videos={unwatchedLater}
          progressById={progressById}
          onTitleClick={() => openPath('/watchlater', false)}
          onViewAll={() => openPath('/watchlater', false)}
          onOpenVideo={(video, background) => openPath(`/watch/${video.youtube_id}`, background)}
          onRemoveVideo={removeWatchLater}
          removeVideoLabel={t('Remove from Watch Later')}
          testId="watch-later-shelf"
          cardTestId="watch-later-card"
          className="mt-2 pt-6 border-t border-shade-27/70"
        />
      )}

      {/* Netflix-style rows for playlists pinned to Tab Manager (unwatched & in-progress only) */}
      {pinnedPlaylists.map((pl) => {
        const unwatched = pl.videos.filter((v) => !progressById.get(v.youtube_id)?.watched)
        if (unwatched.length === 0) return null
        return (
          <VideoShelf
            key={pl.id}
            title={pl.name}
            icon={(
              <svg className="w-4 h-4 text-shade-aa shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h10M4 18h7" />
              </svg>
            )}
            videos={unwatched}
            progressById={progressById}
            onTitleClick={() => openPath(`/playlist/${pl.id}`, false)}
            onViewAll={() => openPath(`/playlist/${pl.id}`, false)}
            onOpenVideo={(video, background) => openPath(`/watch/${video.youtube_id}`, background)}
            headerRight={(
              <button
                type="button"
                onClick={() => unpinPlaylist(pl.id)}
                title={t('Remove from Tab Manager')}
                aria-label={t('Remove from Tab Manager')}
                className="flex h-7 w-7 items-center justify-center rounded-full text-shade-99 hover:bg-shade-27 hover:text-white transition-colors"
              >
                <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            )}
            testId={`pinned-playlist-shelf-${pl.id}`}
            cardTestId="pinned-playlist-card"
            className="mt-6 pt-6 border-t border-shade-27/70"
          />
        )
      })}
    </div>
  )
}

/** A card's frame: a ring on the tab shown in its window, and a close button. */
function TabCard({ tab, index, onSelect, onClose, onPointerDown, onClickCapture, offset, mark, shortcut, children }: {
  tab: OverviewTab
  index: number
  onSelect: () => void
  onClose: () => void
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void
  onClickCapture: (e: React.MouseEvent) => void
  /** How far it's been dragged, while it is. */
  offset: { x: number; y: number } | null
  /** A dragged card would go before or after this one. */
  mark: 'before' | 'after' | null
  /** The key that goes to it, shown as a keycap. */
  shortcut?: string
  children: React.ReactNode
}) {
  return (
    <div
      className={`group relative rounded-2xl p-1.5 -m-1.5 touch-none select-none ${tab.active ? 'ring-2 ring-blue-400' : ''} ${
        offset ? 'z-50 opacity-80 pointer-events-none shadow-2xl' : ''
      }`}
      style={offset ? { transform: `translate(${offset.x}px, ${offset.y}px) scale(0.96)` } : undefined}
      data-testid="tab-card"
      data-tab-id={tab.id}
      data-index={index}
      data-active={tab.active || undefined}
      onPointerDown={onPointerDown}
      onClickCapture={onClickCapture}
      // Images and links drag themselves natively; here a card is what moves.
      onDragStart={(e) => e.preventDefault()}
      onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); onClose() } }}
    >
      {mark && (
        <div className={`absolute top-1 bottom-1 w-1 rounded-full bg-blue-400 z-50 ${mark === 'before' ? '-left-2' : '-right-2'}`} />
      )}
      {children}
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onClose() }}
        className="absolute top-3 right-3 z-40 w-9 h-9 rounded-full bg-shade-0f/80 text-white flex items-center justify-center hoverable:opacity-0 hoverable:group-hover:opacity-100 hoverable:focus:opacity-100 hover:bg-shade-3a transition-opacity"
        aria-label={t('Close tab')}
        title={t('Close tab')}
      >
        <svg viewBox="0 0 16 16" className="w-[18px] h-[18px]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
          <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
        </svg>
      </button>
      {shortcut && (
        <kbd
          className="absolute top-3 left-3 z-40 min-w-9 h-9 px-2 rounded-lg bg-shade-0f/85 text-white border border-shade-3a border-b-[3px] font-sans text-base font-semibold uppercase flex items-center justify-center pointer-events-none"
          aria-label={t('Press {key}', { key: shortcut.toUpperCase() })}
          data-testid="tab-key"
        >
          {shortcut}
        </kbd>
      )}
      {tab.audible && (
        <span className={`absolute top-3 ${shortcut ? 'left-14' : 'left-3'} z-40 w-9 h-9 rounded-full bg-shade-0f/80 text-white flex items-center justify-center`} title={t('Playing')}>
          <svg viewBox="0 0 16 16" className="w-[18px] h-[18px]" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 6.5h2.5L9 3.5v9L5.5 9.5H3zM11 6a3 3 0 0 1 0 4" />
          </svg>
        </span>
      )}
      {/* For the keyboard: the whole card as one button. */}
      <button type="button" className="sr-only" onClick={onSelect}>{shortTitle(tab.title)}</button>
    </div>
  )
}

/** A tab that isn't a video: a picture of its page, its icon and its title. */
function PageCard({ tab, onSelect }: { tab: OverviewTab; onSelect: () => void }) {
  return (
    <div className="cursor-pointer" onClick={onSelect}>
      <div className="relative aspect-video rounded-xl overflow-hidden bg-shade-27 flex items-center justify-center">
        {tab.shot ? (
          <img src={tab.shot} alt="" className="w-full h-full object-cover object-top" />
        ) : tab.icon ? (
          <img src={tab.icon} alt="" className="w-12 h-12 rounded-full object-cover opacity-80" />
        ) : null}
      </div>
      <div className="flex items-center gap-2.5 mt-3">
        {tab.icon && <img src={tab.icon} alt="" className={`w-6 h-6 flex-shrink-0 object-cover ${tab.icon.endsWith('.svg') ? '' : 'rounded-full'}`} />}
        <h3 className="text-sm font-medium text-white line-clamp-2 leading-5">{shortTitle(tab.title)}</h3>
      </div>
    </div>
  )
}
