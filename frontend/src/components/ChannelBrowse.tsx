import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import type { VideoItem, WatchProgress } from '../App'
import type { ChannelLookup } from '../lib/channels'
import { BROWSE_SORTS, BROWSE_TABS } from '../lib/channelBrowse'
import type { BrowseSort, BrowseTab, BrowseView } from '../lib/channelBrowse'
import { onYouTube } from '../lib/links'
import { t, tn } from '../lib/i18n'
import VideoRow from './VideoRow'

type BrowsePlaylist = {
  youtube_id: string
  title: string
  thumbnail_url: string
  video_count: number | null
}

type BrowsePage = {
  videos: VideoItem[]
  playlists: BrowsePlaylist[]
  continuation: string | null
  // On a first page only.
  tabs?: BrowseTab[]
  sorts?: BrowseSort[]
  title?: string
}

type Props = {
  channel: ChannelLookup
  view: BrowseView
  /** `replace` for a change that shouldn't be a step back's worth (the order). */
  onViewChange: (v: BrowseView, replace?: boolean) => void
  /** Search text confining the page to this channel's matches. */
  q?: string
  onChannelClick: (channelId: string) => void
  watchLaterIds?: Set<string>
  onToggleWatchLater?: (video: VideoItem) => void
  onDownload?: (video: VideoItem) => void
  downloadIds?: Set<string>
  progressById?: Map<string, WatchProgress>
}

const tabLabel = (tab: BrowseTab) =>
  tab === 'videos' ? t('Videos') : tab === 'shorts' ? t('Shorts') : tab === 'live' ? t('Live') : t('Playlists')
const sortLabel = (sort: BrowseSort) =>
  sort === 'latest' ? t('Latest') : sort === 'popular' ? t('Popular') : t('Oldest')

/**
 * A channel you don't follow, as YouTube lists it. Nothing here is in the
 * library: each list is asked for when it's opened (see the server's
 * channel_browse.py), which is why it keeps YouTube's own tabs and orders
 * instead of the time window and sorts of a channel you hold.
 */
export default function ChannelBrowse({ channel, view, onViewChange, q = '', onChannelClick, watchLaterIds, onToggleWatchLater, onDownload, downloadIds, progressById }: Props) {
  const channelId = channel.youtube_id
  const query = q.trim()
  const { tab, sort, playlist } = view

  const [videos, setVideos] = useState<VideoItem[]>([])
  const [playlists, setPlaylists] = useState<BrowsePlaylist[]>([])
  const [continuation, setContinuation] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  // What the channel has, kept across lists so the row doesn't blink out while
  // the next one loads. The playlist page doesn't say, so it leaves them be.
  const [tabs, setTabs] = useState<BrowseTab[]>([])
  const [sorts, setSorts] = useState<BrowseSort[]>([])

  // Which list is on screen: a page that arrives for another one is dropped.
  const listSeq = useRef(0)
  const loadingMore = useRef(false)

  const ask = useCallback(async (params: Record<string, string>, signal?: AbortSignal): Promise<BrowsePage> => {
    const qs = new URLSearchParams(params)
    // Quiet: the page says so itself, in the place the list would be.
    const res = await apiFetch(`/api/channels/${channelId}/browse?${qs}`, { quiet: true, signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }, [channelId])

  useEffect(() => {
    const seq = ++listSeq.current
    const ctrl = new AbortController()
    loadingMore.current = false
    setLoading(true); setFailed(false)
    setVideos([]); setPlaylists([]); setContinuation(null); setTitle('')
    // A search covers the whole channel, whatever list it was typed over.
    const params: Record<string, string> = query ? { q: query } : playlist ? { playlist } : { tab, sort }
    ask(params, ctrl.signal).then((d) => {
      if (seq !== listSeq.current) return
      setVideos(d.videos)
      setPlaylists(d.playlists)
      setContinuation(d.continuation)
      setTitle(d.title ?? '')
      if (d.tabs?.length) setTabs(d.tabs)
      if (!query && !playlist) setSorts(d.sorts ?? [])
      setLoading(false)
    }).catch(() => {
      if (seq !== listSeq.current || ctrl.signal.aborted) return
      setFailed(true)
      setLoading(false)
    })
    return () => { ctrl.abort(); listSeq.current += 1 }
  }, [ask, query, playlist, tab, sort, retry])

  const loadMore = useCallback(async () => {
    if (loadingMore.current || !continuation) return
    const seq = listSeq.current
    loadingMore.current = true
    try {
      const d = await ask({ continuation })
      if (seq !== listSeq.current) return
      const add = <T extends { youtube_id: string }>(prev: T[], next: T[]) => {
        const seen = new Set(prev.map((x) => x.youtube_id))
        return [...prev, ...next.filter((x) => !seen.has(x.youtube_id))]
      }
      setVideos((prev) => add(prev, d.videos))
      setPlaylists((prev) => add(prev, d.playlists))
      setContinuation(d.continuation)
    } catch {
      // The list so far stands; it just ends here.
      if (seq === listSeq.current) setContinuation(null)
    } finally {
      if (seq === listSeq.current) loadingMore.current = false
    }
  }, [ask, continuation])

  // The lists don't repeat whose they are on every entry. And a Short among
  // ordinary videos (a search, a playlist) takes an ordinary card: its portrait
  // one, in a column that wide, is taller than the window.
  const rows = useMemo(() => {
    const allShorts = videos.every((v) => v.is_short)
    return videos.map((v) => ({
      ...v,
      is_short: allShorts && v.is_short,
      ...(v.channel_id === channelId ? { channel_name: channel.title, channel_thumbnail: channel.thumbnail_url } : {}),
    }))
  }, [videos, channelId, channel.title, channel.thumbnail_url])

  // Its own name goes to YouTube, this being its page already; a playlist can
  // hold other channels' videos, and those names go to their pages here.
  const openChannel = (id: string) => {
    if (id === channelId) window.open(onYouTube(`https://www.youtube.com/channel/${id}`), '_blank')
    else onChannelClick(id)
  }

  const shownTabs = BROWSE_TABS.filter((k) => tabs.includes(k) || (tabs.length === 0 && k === tab))
  const empty = !loading && !failed && rows.length === 0 && playlists.length === 0

  return (
    <div>
      {query ? (
        <h2 className="mb-4 text-lg font-semibold text-white">{t('“{q}” in this channel', { q: query })}</h2>
      ) : playlist ? (
        <div className="mb-4">
          <button
            type="button"
            onClick={() => onViewChange({ ...view, playlist: null })}
            className="cursor-pointer text-sm text-shade-aa transition-colors hover:text-white"
          >
            ← {t('Playlists')}
          </button>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3">
            <h2 className="text-lg font-semibold text-white">{title}</h2>
            <a
              href={onYouTube(`https://www.youtube.com/playlist?list=${playlist}`)}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-blue-400 hover:text-blue-300"
            >
              {t('Open on YouTube →')}
            </a>
          </div>
        </div>
      ) : (
        <div className="mb-5 flex min-h-10 flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-shade-27">
          <div role="tablist" aria-label={channel.title} className="flex items-center gap-6">
            {shownTabs.map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                onClick={() => { if (k !== tab) onViewChange({ tab: k, sort: 'latest', playlist: null }) }}
                className="relative cursor-pointer pb-2.5 text-sm text-shade-aa transition-colors hover:text-white aria-selected:text-white aria-selected:after:absolute aria-selected:after:inset-x-0 aria-selected:after:bottom-0 aria-selected:after:border-b-2 aria-selected:after:border-white aria-selected:after:content-['']"
              >
                {tabLabel(k)}
              </button>
            ))}
          </div>
          {sorts.length > 0 && tab !== 'playlists' && (
            <div className="mb-1.5 flex gap-0.5 rounded-lg bg-shade-1a p-0.5">
              {BROWSE_SORTS.filter((s) => sorts.includes(s)).map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={sort === s}
                  onClick={() => { if (s !== sort) onViewChange({ ...view, sort: s }, true) }}
                  className={`cursor-pointer whitespace-nowrap rounded-md px-2.5 py-1 text-xs transition-colors ${
                    sort === s ? 'bg-shade-27 font-medium text-white' : 'text-shade-99 hover:text-white'
                  }`}
                >
                  {sortLabel(s)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {loading ? (
        <div className="flex h-40 items-center justify-center text-sm text-shade-aa">{t('Loading...')}</div>
      ) : failed ? (
        <div className="flex h-40 flex-col items-center justify-center gap-3 text-center text-sm text-shade-aa">
          <p>{t('Couldn’t read this channel from YouTube right now. Adding it to your feed still works.')}</p>
          <button
            type="button"
            onClick={() => setRetry((n) => n + 1)}
            className="cursor-pointer rounded-full bg-shade-27 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-shade-3a"
          >
            {t('Retry')}
          </button>
        </div>
      ) : empty ? (
        <div className="flex h-40 items-center justify-center text-sm text-shade-aa">
          {query ? t('No results for “{q}”', { q: query }) : t('Nothing here yet.')}
        </div>
      ) : playlists.length > 0 ? (
        <>
          <div className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(240px,1fr))]">
            {playlists.map((p) => (
              <button
                key={p.youtube_id}
                type="button"
                onClick={() => onViewChange({ ...view, playlist: p.youtube_id })}
                className="group flex cursor-pointer flex-col text-left"
              >
                <span className="relative block aspect-video w-full overflow-hidden rounded-xl bg-shade-27">
                  {p.thumbnail_url && <img src={p.thumbnail_url} alt="" loading="lazy" className="h-full w-full object-cover" />}
                  {p.video_count !== null && (
                    <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-xs font-medium text-white">
                      {tn(p.video_count, '{n} video', '{n} videos')}
                    </span>
                  )}
                </span>
                <span className="mt-2 line-clamp-2 block text-sm font-medium leading-5 text-white group-hover:text-blue-400">{p.title}</span>
              </button>
            ))}
          </div>
          {continuation && (
            <div className="flex justify-center py-6">
              <button
                type="button"
                onClick={() => void loadMore()}
                className="cursor-pointer rounded-full bg-shade-27 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-shade-3a"
              >
                {t('Show more')}
              </button>
            </div>
          )}
        </>
      ) : (
        <VideoRow
          progressById={progressById}
          group={{ name: '', icon: '', sort_order: 0, videos: rows }}
          onChannelClick={openChannel}
          watchLaterIds={watchLaterIds}
          onToggleWatchLater={onToggleWatchLater}
          onDownload={onDownload}
          downloadIds={downloadIds}
          onLoadMore={loadMore}
          hasMore={!!continuation}
        />
      )}
    </div>
  )
}
