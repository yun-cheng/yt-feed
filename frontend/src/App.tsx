import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { apiFetch } from './lib/api'
import * as undoable from './lib/undo'
import { BROWSE_DEFAULT, parseBrowse, writeBrowse } from './lib/channelBrowse'
import type { BrowseView } from './lib/channelBrowse'
import { captureFilters, forPage, hasAnyFilter, isActive, listPresets, savePreset, deletePreset } from './lib/presets'
import type { Preset } from './lib/presets'
import Toaster from './components/Toaster'
import { startNotificationPolling } from './hooks/notificationStore'
import { loadSummaries, useSummarisedIds } from './hooks/summaryStore'
import { loadPlaylistMemberships } from './hooks/playlistStore'
import { loadCardNotes } from './hooks/notesStore'
import Sidebar from './components/Sidebar'
import TopBar from './components/TopBar'
import VideoRow from './components/VideoRow'
import ChannelsPage from './components/ChannelsPage'
import ChannelPage from './components/ChannelPage'
import DownloadsPage from './components/DownloadsPage'
import SearchPage from './components/SearchPage'
import { preloadYouTubeApi } from './components/VideoCard'
import PlaylistsPage from './components/PlaylistsPage'
import type { PlaylistSummary } from './components/PlaylistsPage'
import PlaylistPage from './components/PlaylistPage'
import WatchPage from './components/WatchPage'
import type { SearchMode, TopBarVariant } from './components/TopBar'
import ImportedPage from './components/ImportedPage'
import YouTubeHomePage from './components/YouTubeHomePage'
import LikedPage from './components/LikedPage'
import SummariesPage from './components/SummariesPage'
import type { SummaryFeedItem } from './components/SummariesPage'
import HistoryPage from './components/HistoryPage'
import ImportDialog from './components/ImportDialog'
import type { ImportResult } from './components/ImportDialog'
import LocalPage, { addLocalFolder } from './components/LocalPage'
import LocalFolderPage from './components/LocalFolderPage'
import LocalWatchPage from './components/LocalWatchPage'
import SettingsPage, { SETTINGS_NAVIGATED } from './components/SettingsPage'
import AdminPage from './components/AdminPage'
import { fetchFolders, fetchFolderVideos } from './lib/local'
import type { LocalFolder, LocalVideo } from './lib/local'
import { DEFAULT_RANGE, formatAge, inWindow, parseAge, stampMs } from './lib/timeWindow'
import { DEFAULT_PAGES, DEFAULT_WATCH_STATUSES, defaultsFor, setPageDefaultOverrides } from './lib/pageDefaults'
import type { TimeRange } from './lib/timeWindow'
import { t } from './lib/i18n'
import { hasHomeSync, requestExtensionHomeSync, requestExtensionLikesSync } from './lib/ext'
import { TITLE_RANK, useDocumentTitle } from './lib/title'
import { savePref } from './lib/prefs'

export type DownloadItem = {
  youtube_id: string
  title: string
  channel_id: string
  channel_name: string
  channel_thumbnail?: string
  thumbnail_url: string
  duration_seconds: number
  published_at: string
  view_count: number
  like_count: number
  score: number
  status: 'downloading' | 'ready' | 'error'
  error: string
  filesize: number
  created_at: string | null
}

export type VideoItem = {
  youtube_id: string
  title: string
  channel_id: string
  channel_name?: string
  channel_thumbnail?: string
  thumbnail_url: string
  published_at: string
  view_count: number
  like_count: number
  duration_seconds: number
  is_short?: boolean
  score: number
  // Read off one of YouTube's lists (a channel you don't follow): the view
  // count and the age are rounded, and there's no like count to show.
  rough?: boolean
  // When this row joined the list it came from — set on Watch Later and
  // Imported, absent in the feed, where there's no such moment.
  created_at?: string | null
  // Channel-specific labels drawn from the title (channel page only).
  // undefined = not present in payload; null = not labeled yet; [] = no labels.
  title_labels?: string[] | null
  // The channel's subscriber count, on the watch page's own fetch (and
  // Imported). null = never learned, which the watch page then asks for.
  channel_subscribers?: number | null
}

// A video you've watched (or started): a feed video plus where you got to.
export type HistoryItem = VideoItem & {
  position_seconds: number
  watched: boolean
  watched_at: string | null
}

// What a card needs to draw its resume bar — the subset of HistoryItem the
// feed/grid pass around, keyed by video id.
export type WatchProgress = {
  position_seconds: number
  watched: boolean
}

export type TagInfo = {
  name: string
  group: string
  icon: string
  channel_count: number
}

// A channel-page topic chip: a title-derived label and its whole-channel count.
export type LabelCount = {
  name: string
  count: number
}

export type FeedGroup = {
  name: string
  icon: string
  sort_order: number
  videos: VideoItem[]
}

export type FeedResponse = {
  categories: { name: string; icon: string; sort_order: number }[]
  groups: FeedGroup[]
  age: string
}

// ── Watch status ────────────────────────────────────────────

// The three states a video can be in. Derived from watch history, not stored:
// no entry = never opened, an entry = started, an entry with `watched` = finished.
export const WATCH_STATUSES = [
  { value: 'unwatched', label: 'Unwatched', icon: '🆕' },
  { value: 'in_progress', label: 'In progress', icon: '▶️' },
  { value: 'watched', label: 'Watched', icon: '✅' },
] as const

export { DEFAULT_WATCH_STATUSES }

// The History page only ever lists videos you've started, so 'unwatched' has
// nothing to match there and isn't offered.
export const HISTORY_WATCH_OPTIONS = WATCH_STATUSES.filter(w => w.value !== 'unwatched')
const WATCH_STATUS_KEY = 'watch_statuses' as const

export function loadWatchStatuses(): string[] {
  // The URL is the source of truth (see parseQuery); this is the fallback for a
  // cold load with no `watch` param — your last choice, remembered.
  try {
    const raw = JSON.parse(localStorage.getItem(WATCH_STATUS_KEY) || 'null')
    if (Array.isArray(raw) && raw.every(v => typeof v === 'string')) return raw
  } catch { /* fall through to the default */ }
  return defaultsFor('feed').watch
}

// ── Video length ────────────────────────────────────────────

// Four buckets, cut where a viewing decision is actually made: something to put
// on between two other things, a coffee, a sitting, an evening.
//
// YouTube's own filter cuts at 4 and 20, and this started there for the
// familiarity. It moved because 4/20 put HALF this library in the middle chip
// (31/52/17) while 5/10/20 spreads it 37/23/24/17 — and a chip that holds half
// of everything narrows almost nothing, which is the one thing a filter is for.
//
// The bounds are in the names on purpose. They're the whole meaning of a
// bucket, so moving one should retire the old name rather than quietly re-point
// a saved preset at a range its owner never chose — an unknown name is dropped
// (see wanted_lengths), which loses the filter loudly instead.
//
// The backend has the same table — LENGTH_BUCKETS in routers/tags.py — because
// the paged lists filter in SQL and the rest filter here. They have to agree,
// or "10-20 min" would mean one thing on the feed and another on Watch Later.
export const VIDEO_LENGTHS = [
  { value: 'under5', label: 'Under 5 min', icon: '⚡' },
  { value: '5to10', label: '5–10 min', icon: '☕' },
  { value: '10to20', label: '10–20 min', icon: '⏱️' },
  { value: 'over20', label: 'Over 20 min', icon: '🍿' },
] as const

// Half-open [min, max) in seconds, so the boundaries belong to exactly one
// bucket and 5:00 is never both "under 5" and "5-10".
const LENGTH_BOUNDS: Record<string, { min: number; max: number }> = {
  under5: { min: 0, max: 5 * 60 },
  '5to10': { min: 5 * 60, max: 10 * 60 },
  '10to20': { min: 10 * 60, max: 20 * 60 },
  over20: { min: 20 * 60, max: Infinity },
}

/** Which bucket a runtime falls in, or null when there's no runtime to go on.
 *
 *  A missing duration reads as 0 in the payload, and 0 is not "under five
 *  minutes" — it's "we don't know". Saying otherwise would quietly stuff every
 *  unprobed video into the shortest bucket. */
export function lengthOf(seconds: number): string | null {
  if (!seconds || seconds <= 0) return null
  const hit = VIDEO_LENGTHS.find(({ value }) => {
    const b = LENGTH_BOUNDS[value]
    return seconds >= b.min && seconds < b.max
  })
  return hit?.value ?? null
}

/** Keep the videos whose runtime falls in one of the chosen buckets.
 *
 *  Selecting every bucket — or none — means "don't filter", the same rule the
 *  watch statuses and the tags follow. Which is also how a video of unknown
 *  length comes back: it belongs to no bucket, so any actual selection drops
 *  it, and only "no filter at all" returns it.
 *
 *  The client-side half, for the pages that hold their whole list already. The
 *  feed and a channel page are paged from the server and filter there — the
 *  same split filterBySummarised describes. */
export function filterByLength<T extends VideoItem>(videos: T[], lengths: string[]): T[] {
  if (lengths.length === 0 || lengths.length >= VIDEO_LENGTHS.length) return videos
  return videos.filter(v => {
    const bucket = lengthOf(v.duration_seconds)
    return bucket !== null && lengths.includes(bucket)
  })
}

// ── URL helpers ─────────────────────────────────────────────

// NB: there's no 'watch' page — /watch/:id is a full-screen overlay rendered on
// top of whichever page you were on (see selectedVideoId), so that page stays
// mounted underneath with its scroll and loaded videos intact.
// 'local' is the list of local folders; 'localfolder' is one folder's videos.
// /local/:folderId/:videoId is likewise an OVERLAY over the folder page.
type Page = 'feed' | 'youtubehome' | 'channels' | 'channel' | 'watchlater' | 'liked' | 'summaries' | 'downloads' | 'search' | 'playlists' | 'playlist' | 'imported' | 'history' | 'local' | 'localfolder' | 'settings' | 'admin'

type PathState = {
  page: Page
  channelId: string | null
  playlistId: number | null
  videoId: string | null
  startAt: number | null
  localFolderId: number | null
  localVideoId: string | null
}

/**
 * `?t=` — where to start the video, in whole seconds.
 *
 * A HANDOFF rather than a filter: something that already knows where you are
 * says so, once. The browser extension's watch-page button is the one thing
 * that writes it, passing YouTube's own playback position so the app picks up
 * mid-video instead of restarting.
 *
 * That's why it lives here with `videoId` — "which video, and where in it" —
 * rather than in `parseQuery` beside the sort and the window. Those describe a
 * view and survive every filter change; this one is spent on arrival.
 */
export function parseStartAt(search: string = window.location.search): number | null {
  const t = new URLSearchParams(search).get('t')
  // An empty `?t=` is absent, not zero — `Number('')` is 0, which would read as
  // a deliberate "start at the top" and override the app's own resume position.
  if (t === null || t.trim() === '') return null
  // Whole seconds only. YouTube's own `1m30s` spelling is deliberately not
  // accepted: nothing that links here writes it, and a timestamp we half
  // understand would silently start at 0, which is worse than ignoring it.
  const n = Number(t)
  return Number.isInteger(n) && n >= 0 ? n : null
}

function parsePath(): PathState {
  const path = window.location.pathname
  const base = {
    channelId: null, playlistId: null, videoId: null, startAt: null,
    localFolderId: null, localVideoId: null,
  }
  if (path === '/youtube-home') return { page: 'youtubehome', ...base }
  if (path === '/channels') return { page: 'channels', ...base }
  if (path === '/watchlater') return { page: 'watchlater', ...base }
  if (path === '/liked') return { page: 'liked', ...base }
  if (path === '/summaries') return { page: 'summaries', ...base }
  if (path === '/downloads') return { page: 'downloads', ...base }
  if (path === '/imported') return { page: 'imported', ...base }
  if (path === '/history') return { page: 'history', ...base }
  if (path === '/search') return { page: 'search', ...base }
  if (path === '/playlists') return { page: 'playlists', ...base }
  if (path === '/local') return { page: 'local', ...base }
  // /settings/<section> is a layer inside Settings, which reads it itself.
  if (path === '/settings' || path.startsWith('/settings/')) return { page: 'settings', ...base }
  if (path === '/admin') return { page: 'admin', ...base }
  // /local/:folderId, optionally with a video — the video is an overlay over the
  // folder page, the same arrangement /watch/:id has over the feed.
  const lm = path.match(/^\/local\/(\d+)(?:\/([^/]+))?/)
  if (lm) return { page: 'localfolder', ...base, localFolderId: Number(lm[1]), localVideoId: lm[2] ?? null }
  // /watch/:id is a full-screen OVERLAY, not a page — the underlying page stays
  // mounted behind it. `page` is the underlying page (feed by default on a cold
  // load); `videoId` drives the overlay.
  const wm = path.match(/^\/watch\/([^/]+)/)
  if (wm) return { page: 'feed', ...base, videoId: wm[1], startAt: parseStartAt() }
  const pm = path.match(/^\/playlist\/(\d+)/)
  if (pm) return { page: 'playlist', ...base, playlistId: Number(pm[1]) }
  const m = path.match(/^\/channel\/([^/]+)/)
  if (m) return { page: 'channel', ...base, channelId: m[1] }
  return { page: 'feed', ...base }
}

// What each page opens on — built in, with your overrides from Settings on top.
// See lib/pageDefaults.ts.
/** A page's opening window, as the ticks the slider speaks. */
const defaultRange = (page: string) => parseAge(defaultsFor(page).age) ?? DEFAULT_RANGE

// Which controls each page actually has. A param a page can't change is never
// written, so a URL only ever shows filters that page offers.
//
// These same sets decide what the sidebar renders: a filter that can't change
// what you're looking at shouldn't be there to click, and it shouldn't be in the
// URL either. One table, so the two can't disagree.
const USES_WINDOW = new Set(['feed', 'youtubehome', 'channel', 'watchlater', 'liked', 'summaries', 'imported', 'downloads', 'history', 'playlist'])
/** Whether a page has a time window at all (Channels, a grid of channels, doesn't). */
export const pageHasWindow = (page: string) => USES_WINDOW.has(page)
const USES_SORT = new Set(['feed', 'youtubehome', 'channel', 'channels', 'watchlater', 'liked', 'summaries', 'imported', 'downloads', 'history', 'playlist'])
const USES_WATCH = new Set(['feed', 'youtubehome', 'watchlater', 'liked', 'summaries', 'channel', 'history', 'imported', 'playlist'])
const USES_SHORTS = new Set(['feed', 'youtubehome', 'channel', 'history'])
// Tags are attached to channels, so they only filter lists of subscribed
// channels' videos. A channel page swaps them for that channel's own topics;
// imported videos come from channels you don't follow and have no tags at all.
const USES_TAGS = new Set(['feed', 'watchlater', 'liked', 'summaries', 'history', 'channels'])
// "Show hidden channels" only changes the home feed's query.
const USES_HIDDEN = new Set(['feed'])
// "Summarised only" works anywhere videos are listed and a summary can exist:
// the two server-paged lists filter in SQL (see routers/summaries.py's
// summarised_video_ids), the rest client-side off the map every card already
// reads. Not on `channels`, which lists channels rather than videos.
const USES_SUMMARISED = new Set(['feed', 'youtubehome', 'channel', 'watchlater', 'liked', 'history', 'imported', 'playlist'])
// "How long is it" applies wherever videos are listed, for the same reason the
// summarised filter does — and split the same way: the two server-paged lists
// filter in SQL (LENGTH_BUCKETS in routers/tags.py), the rest client-side off
// the duration every card already shows.
const USES_LENGTH = new Set(['feed', 'youtubehome', 'channel', 'watchlater', 'liked', 'summaries', 'history', 'imported', 'playlist'])
/**
 * The pages the search box can be confined to in place — every one that holds
 * its whole list already, so it filters on the client under the page's own
 * window, sort and sidebar filters. The value is the scope button's words.
 * (A channel is scoped too, but it searches on the server; see searchChannel.)
 */
export const SEARCHABLE_PAGES: Partial<Record<Page, string>> = {
  youtubehome: 'In YouTube Home',
  channels: 'In channels',
  history: 'In history',
  watchlater: 'In Watch Later',
  liked: 'In Liked',
  summaries: 'In summaries',
  downloads: 'In downloads',
  imported: 'In imported',
  playlist: 'In this playlist',
}

// What the sidebar should offer on a given page.
//
// `shorts` is the one thing besides the page that can close a section: a Short
// is a Short, all of them under a few minutes, so the length buckets would be
// one chip that keeps everything and three that can only empty the page.
export const pageFilters = (page: string, shorts = false) => ({
  watchStatus: USES_WATCH.has(page),
  tags: USES_TAGS.has(page),
  hidden: USES_HIDDEN.has(page),
  contentMode: USES_SHORTS.has(page),
  summarised: USES_SUMMARISED.has(page),
  // Only where the mode governs the list: Watch Later and Imported never split
  // into Videos and Shorts, so nothing about the mode can close their buckets.
  length: USES_LENGTH.has(page) && !(USES_SHORTS.has(page) && shorts),
})

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(v => b.includes(v))

// The bar is named for the page. A local folder folds into the Local bar it
// sits on top of; one playlist does NOT fold into the playlists grid, because
// unlike that grid it's a list of videos and gets the library pages' own
// time-and-sort bar.
const TOPBAR_ALIAS: Record<string, TopBarVariant> = { localfolder: 'local' }
const topBarVariant = (page: Page): TopBarVariant =>
  TOPBAR_ALIAS[page] ?? (page as TopBarVariant)

type QueryState = {
  tags: string[]
  age: TimeRange
  sort: string
  shorts: boolean
  // null = absent from the URL, so use the page's default. [] = an explicit
  // "no filter" (?watch=none) — not the same thing.
  watch: string[] | null
  label: string | null
  showHidden: boolean
  // URL-only, deliberately: "show me the ones I've had summarised" is a look at
  // the list, not a standing preference like the watch statuses. It shouldn't
  // still be on tomorrow, and a link to it should carry it.
  summarised: boolean
  // Likewise URL-only: a length is something you're in the mood for this
  // afternoon, not a standing preference. Empty is the default and the "no
  // filter" value at once, so unlike `watch` it needs no way to spell nothing.
  length: string[]
  q: string
  searchMode: SearchMode
  // A channel you don't follow: which of its lists is showing.
  browse: BrowseView
}

function parseQuery(page: Page): QueryState {
  const p = new URLSearchParams(window.location.search)
  const d = defaultsFor(page)
  const watch = p.get('watch')
  return {
    tags: p.get('tags')?.split(',').filter(Boolean) ?? [],
    age: parseAge(p.get('age')) ?? parseAge(d.age) ?? DEFAULT_RANGE,
    sort: p.get('sort') || d.sort,
    shorts: p.get('shorts') === '1',
    watch: watch === null ? null : watch === 'none' ? [] : watch.split(',').filter(Boolean),
    label: p.get('label'),
    showHidden: p.get('hidden') === '1',
    summarised: p.get('summarised') === '1',
    length: p.get('length')?.split(',').filter(Boolean) ?? [],
    q: p.get('q') || '',
    searchMode: page === 'search' && p.get('source') === 'youtube' ? 'youtube' : 'feed',
    browse: page === 'channel' ? parseBrowse(p) : BROWSE_DEFAULT,
  }
}

export type UrlState = {
  page: string
  channelId?: string | null
  playlistId?: number | null
  tags?: string[]
  age?: TimeRange
  sort?: string
  shorts?: boolean
  watch?: string[]
  label?: string | null
  showHidden?: boolean
  summarised?: boolean
  length?: string[]
  q?: string
  searchMode?: SearchMode
  browse?: BrowseView
}

export function buildPath(s: UrlState): string {
  const { page } = s
  const d = defaultsFor(page)
  const params = new URLSearchParams()
  if (USES_TAGS.has(page) && s.tags?.length) params.set('tags', s.tags.join(','))
  if (USES_WINDOW.has(page) && s.age) {
    const age = formatAge(s.age)
    if (age !== d.age) params.set('age', age)
  }
  if (USES_SORT.has(page) && s.sort && s.sort !== d.sort) params.set('sort', s.sort)
  if (USES_SHORTS.has(page) && s.shorts) params.set('shorts', '1')
  if (USES_WATCH.has(page) && s.watch && !sameSet(s.watch, d.watch)) {
    // Selecting nothing means "no filter", which has to be spelled out — an
    // absent param means "use the default", and here they differ.
    params.set('watch', s.watch.length ? s.watch.join(',') : 'none')
  }
  if (page === 'channel' && s.label) params.set('label', s.label)
  if (page === 'channel' && s.browse) writeBrowse(params, s.browse)
  if (USES_HIDDEN.has(page) && s.showHidden) params.set('hidden', '1')
  if (USES_SUMMARISED.has(page) && s.summarised) params.set('summarised', '1')
  if (USES_LENGTH.has(page) && s.length?.length) params.set('length', s.length.join(','))
  // `q` on the search page is the search; on a channel page it's the search
  // CONFINED to that channel, which is the channel page filtered by text, and
  // on a library page (History, a playlist, …) it's that page filtered the
  // same way. Same param every time — the page it sits on is what says which.
  if ((page === 'search' || page === 'channel' || page in SEARCHABLE_PAGES) && s.q) params.set('q', s.q)
  if (page === 'search' && s.searchMode === 'youtube') params.set('source', 'youtube')
  const qs = params.toString()

  const path = page === 'feed' ? '/'
    : page === 'youtubehome' ? '/youtube-home'
    : page === 'channel' && s.channelId ? `/channel/${s.channelId}`
    // Carries its id like a channel page does, so its window and sort can ride
    // in the query beside it and survive a refresh.
    : page === 'playlist' && s.playlistId != null ? `/playlist/${s.playlistId}`
    // A folder's own path is /local/:id, pushed directly.
    : page === 'localfolder' ? '/local'
    // A section of Settings keeps its own path (SettingsPage owns it).
    : page === 'settings' && location.pathname.startsWith('/settings/') ? location.pathname
    : `/${page}`
  return qs ? `${path}?${qs}` : path
}

// What one page's control bar is set to. Every page in DEFAULT_PAGES has its
// own, so switching pages never carries a window or a sort across — the feed's
// "past 3 days, by likes" and Watch Later's "all time, by when I saved it" are
// both live at once, each where it belongs.
export type PageView = { age: TimeRange; sort: string }

/**
 * A search picks the order up, and hands it back.
 *
 * Starting one switches the page to Relevance — a search is a question about
 * words, and answering it in like-count order buries the video you typed the
 * words for. Ending one puts back the sort that was in force before, so the
 * search borrows the bar rather than resetting it.
 *
 * Only the two EDGES do anything: pick another sort mid-search and it stands,
 * and a link that arrives with its own `sort` is left exactly as it came.
 * Writes the page's view directly rather than through `setSort`, which would
 * aim at whatever page is showing when a search ends elsewhere.
 */
function useSearchSort(
  searching: boolean,
  page: Page,
  sort: string,
  setViews: Dispatch<SetStateAction<Record<string, PageView>>>,
) {
  const wasSearching = useRef(searching)
  const sortBefore = useRef<string | null>(null)
  useEffect(() => {
    const was = wasSearching.current
    wasSearching.current = searching
    if (was === searching) return
    const setSort = (s: string) => setViews(v => ({ ...v, [page]: { ...v[page], sort: s } }))
    if (searching) {
      sortBefore.current = sort
      if (sort !== 'relevance') setSort('relevance')
    } else if (sort === 'relevance') {
      setSort(sortBefore.current ?? defaultsFor(page).sort)
    }
  }, [searching, page, sort, setViews])
}

/** Every page at its own opening settings. */
function defaultViews(): Record<string, PageView> {
  return Object.fromEntries(DEFAULT_PAGES.map(p => [
    p, { age: defaultRange(p), sort: defaultsFor(p).sort },
  ]))
}

// Map the URL onto app state: whichever page is showing takes the URL's sort /
// window / watch values, everything else starts at its own default. Used both
// on a cold load and on back/forward, so the two can't drift apart.
function stateFromUrl() {
  const path = parsePath()
  const q = parseQuery(path.page)
  const owns = (...pages: Page[]) => pages.includes(path.page)
  const views = defaultViews()
  if (views[path.page]) views[path.page] = { age: q.age, sort: q.sort }
  return {
    ...path,
    q: q.q,
    searchMode: q.searchMode,
    // A `?q=` on a channel page IS the scope — there's nowhere else it could be
    // confined to — so the URL never has to name the channel twice.
    inChannel: owns('channel') && q.q ? path.channelId : null,
    // Likewise on a library page: a `?q=` there is a search of that list.
    inPage: path.page in SEARCHABLE_PAGES && q.q ? path.page : null,
    tags: q.tags,
    contentMode: (q.shorts ? 'shorts' : 'videos') as 'videos' | 'shorts',
    showHidden: q.showHidden,
    summarised: q.summarised,
    lengths: q.length,
    views,
    watchStatuses: owns('feed', 'youtubehome', 'watchlater', 'imported') && q.watch !== null ? q.watch : loadWatchStatuses(),
    channelWatchStatuses: owns('channel') && q.watch !== null ? q.watch : defaultsFor('channel').watch,
    playlistWatchStatuses: owns('playlist') && q.watch !== null ? q.watch : defaultsFor('playlist').watch,
    likedWatchStatuses: owns('liked') && q.watch !== null ? q.watch : defaultsFor('liked').watch,
    summariesWatchStatuses: owns('summaries') && q.watch !== null ? q.watch : defaultsFor('summaries').watch,
    historyWatchStatuses: owns('history') && q.watch !== null ? q.watch : defaultsFor('history').watch,
    selectedLabel: owns('channel') ? q.label : null,
    browse: q.browse,
  }
}

// ── List helpers ─────────────────────────────────────────────

/**
 * Keep the rows whose moment falls inside the window.
 *
 * *Which* moment is the caller's to say, and that's the point. The home feed
 * and a channel page window by publish date, because they're asking what's new.
 * A library page windows by the moment the row joined the list — when you saved
 * it, imported it, downloaded it, watched it — because that's the only date
 * that page is about. Windowing Watch Later by publish date would answer a
 * question nobody asked (you save decade-old videos all the time) and it
 * wouldn't agree with the sort sitting right next to it.
 *
 * Filtered here rather than by the API, but to the same bounds the backend
 * would apply — one range, one pair of comparisons.
 */
export function filterByTime<T>(
  items: T[],
  age: TimeRange,
  stampOf: (item: T) => string | null | undefined,
): T[] {
  const now = Date.now()
  return items.filter(item => inWindow(stampOf(item), age, now))
}

export function watchStatusOf(videoId: string, progressById: Map<string, WatchProgress>): string {
  const p = progressById.get(videoId)
  if (!p) return 'unwatched'
  return p.watched ? 'watched' : 'in_progress'
}

// Selecting every status — or none — means "don't filter", matching both the tag
// filter and the backend's `watch` param, so an empty selection can never leave
// you staring at a blank page wondering why.
export function filterByWatchStatus<T extends VideoItem>(
  videos: T[],
  statuses: string[],
  progressById: Map<string, WatchProgress>,
): T[] {
  if (statuses.length === 0 || statuses.length >= WATCH_STATUSES.length) return videos
  return videos.filter(v => statuses.includes(watchStatusOf(v.youtube_id, progressById)))
}

// ── Tag selection: for, against, or neither ─────────────────
//
// A selection is a flat list of tag names, each optionally prefixed `-` to mean
// "everything BUT this" — so `['piano', '-chinese']` is piano channels that
// aren't Chinese. One list rather than two keeps the URL, the query param and
// every consumer on a single shape.
//
// Only the FIRST character is the marker: tag names contain hyphens (`film-tv`,
// `real-estate`, `language-learning`) and none of them start with one.

/** Is this selection entry an exclusion? */
export const isExcluded = (t: string) => t.startsWith('-')
/** The tag itself, whichever way it was selected. */
export const tagName = (t: string) => (isExcluded(t) ? t.slice(1) : t)

/** Put a tag into one of its two states, or take it back out of that one.
 *
 *  The chip is split: its body means "only this", the segment beside it means
 *  "not this", and each is its own undo — clicking the state a tag is already in
 *  clears it. So neither meaning is reached by cycling past the other, which is
 *  what a single toggling button would have forced (and what would have made
 *  clearing an include refetch the feed on the way through "exclude").
 *
 *  A tag already set the OTHER way is flipped in place rather than moved to the
 *  end, so the filter pills don't reshuffle under the cursor. */
export function setTagState(selected: string[], tag: string, exclude: boolean): string[] {
  const entry = exclude ? `-${tag}` : tag
  if (selected.includes(entry)) return selected.filter(t => t !== entry)
  const other = exclude ? tag : `-${tag}`
  return selected.includes(other)
    ? selected.map(t => (t === other ? entry : t))
    : [...selected, entry]
}

/**
 * Narrow a loaded list to videos whose title or channel name holds every word
 * of the query — the client-side half of a scoped search, for the pages that
 * hold their whole list already (see SEARCHABLE_PAGES). A channel page is
 * paged from the server, so its search runs there.
 *
 * Every word, in any order and anywhere: "piano jazz" finds "Jazz Piano
 * Lessons". Case and width are folded (NFKC), so a full-width query finds a
 * half-width title. The channel name counts because in a list you built you
 * remember who as often as what.
 */
export function filterByText<T extends { title: string; channel_name?: string }>(videos: T[], q: string): T[] {
  const fold = (t: string) => t.normalize('NFKC').toLowerCase()
  const words = fold(q).split(/\s+/).filter(Boolean)
  if (words.length === 0) return videos
  return videos.filter(v => {
    const hay = fold(`${v.title} ${v.channel_name ?? ''}`)
    return words.every(w => hay.includes(w))
  })
}

/** Narrow a loaded list to videos that have a finished summary.
 *
 *  The client-side half of the sidebar's "Summarised" filter, for the pages
 *  that hold their whole list already (Watch Later, History, Imported, a
 *  playlist). The feed and a channel page are paged from the server and filter
 *  there instead, so `total` and the offsets stay honest — the same split the
 *  watch-status filter makes, for the same reason.
 */
export function filterBySummarised<T extends VideoItem>(
  videos: T[],
  only: boolean,
  summarised: Set<string>,
): T[] {
  if (!only) return videos
  return videos.filter(v => summarised.has(v.youtube_id))
}

// Apply the sidebar's tag selection to an already-loaded list: OR within a tag
// group (section), AND across groups — the same rule the backend's /tags/feed
// uses, so a filtered feed and a filtered library agree.
export function filterByTags<T extends VideoItem>(
  videos: T[],
  selectedTags: string[],
  tags: TagInfo[],
  tagChannels: Map<string, Set<string>>,
): T[] {
  if (selectedTags.length === 0) return videos

  // Exclusions are a flat veto: a channel carrying an excluded tag is out
  // whatever else it carries, and whichever group the tag belongs to. Grouping
  // them the way inclusions are grouped would make "not Chinese" mean "not
  // Chinese OR not Japanese" as soon as you excluded a second language, which
  // is nobody's reading of two crossed-out chips.
  const banned = new Set(
    selectedTags.filter(isExcluded).flatMap(t => [...(tagChannels.get(tagName(t)) ?? [])])
  )

  // Inclusions keep the old rule: OR within a group, AND across groups.
  const included = selectedTags.filter(t => !isExcluded(t))
  const byGroup = new Map<string, string[]>()
  for (const t of included) {
    const group = tags.find(x => x.name === t)?.group ?? '__ungrouped__'
    byGroup.set(group, [...(byGroup.get(group) ?? []), t])
  }
  // null, not an empty set: excluding without including anything means "all of
  // it except these", which is a filter — an empty set would be a blank page.
  const allowed = included.length === 0 ? null : ([...byGroup.values()].reduce<Set<string> | null>((acc, groupTags) => {
    const ids = new Set(groupTags.flatMap(t => [...(tagChannels.get(t) ?? [])]))
    return acc === null ? ids : new Set([...acc].filter(id => ids.has(id)))
  }, null) ?? new Set<string>())

  return videos.filter(v =>
    (allowed === null || allowed.has(v.channel_id)) && !banned.has(v.channel_id))
}

/**
 * Order an already-loaded list. Anything it doesn't recognise — 'recent' above
 * all — leaves the order alone, which is how the library pages get "newest
 * first by when it joined the list" for free: that's the order the API returns
 * them in, and every filter above preserves it.
 */
export function sortVideos<T extends VideoItem>(videos: T[], sort: string): T[] {
  const v = [...videos]
  if (sort === 'views') return v.sort((a, b) => b.view_count - a.view_count)
  if (sort === 'score') return v.sort((a, b) => b.score - a.score)
  if (sort === 'likes') return v.sort((a, b) => b.like_count - a.like_count)
  if (sort === 'like%') return v.sort((a, b) => {
    const ra = a.view_count > 0 ? a.like_count / a.view_count : 0
    const rb = b.view_count > 0 ? b.like_count / b.view_count : 0
    return rb - ra
  })
  if (sort === 'oldest') return v.sort((a, b) => (stampMs(a.published_at) ?? 0) - (stampMs(b.published_at) ?? 0))
  if (sort === 'newest') return v.sort((a, b) => (stampMs(b.published_at) ?? 0) - (stampMs(a.published_at) ?? 0))
  return v
}

// ── App ─────────────────────────────────────────────────────

const ACTIVE_INTERVAL = 5 * 60 * 1000  // 5 min when visible
const INACTIVE_INTERVAL = 15 * 60 * 1000  // 15 min when hidden

const FEED_PAGE_SIZE = 60  // home-feed pagination: videos fetched per page

// The tab title of each page that has one name. The same words as its
// sidebar entry.
const PAGE_TITLES: Partial<Record<Page, string>> = {
  youtubehome: 'YouTube Home',
  channels: 'Channels',
  watchlater: 'Watch Later',
  liked: 'Liked',
  summaries: 'Summaries',
  downloads: 'Downloads',
  playlists: 'Playlists',
  imported: 'Imported',
  history: 'History',
  local: 'Local',
  settings: 'Settings',
  admin: 'Admin',
}

export default function App() {
  // Init from URL once on mount (reads localStorage + parses URL).
  const init = useMemo(() => stateFromUrl(), [])
  const [page, setPageRaw] = useState<Page>(init.page)
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<number | null>(init.playlistId)
  // In-app watch page: the video id from the URL, plus the VideoItem we arrived
  // with (null on cold load / back-forward, where WatchPage fetches by id).
  const [selectedVideoId, setSelectedVideoId] = useState<string | null>(init.videoId)
  const [selectedVideo, setSelectedVideo] = useState<VideoItem | null>(null)
  // Where in that video to start, when the URL said so (see `parseStartAt`).
  const [startAt, setStartAt] = useState<number | null>(init.startAt)
  // Which side panel the overlay opens on, when we were sent somewhere specific
  // — a summary notification opens the Ask panel holding it. Null everywhere
  // else, which is the watch page's own default.
  const [watchPanel, setWatchPanel] = useState<'transcript' | 'ask' | null>(null)
  // Whether the overlay is open OVER A PAGE WE NAVIGATED FROM — which is what
  // lets popstate tell "closing the overlay" (leave the underlying page exactly
  // as it was) from a real page nav.
  //
  // False on a cold load of /watch/:id even though the overlay is open, because
  // there's nothing behind it: the page under the overlay is the default `feed`
  // parsePath falls back to, not somewhere you were. Refreshing on a video and
  // pressing back has to rebuild the previous page from its URL like any other
  // navigation — treating it as a close would strand you on that default feed.
  // A cold load of /local/:folder/:video has always worked this way.
  const overlayOpenRef = useRef<boolean>(false)
  const [searchInput, setSearchInput] = useState<string>(init.q)
  const [searchMode, setSearchMode] = useState<SearchMode>(init.searchMode)
  const [searchSubmitSeq, setSearchSubmitSeq] = useState(0)
  // Search scope: the channel a search is confined to. Set, the box filters that
  // channel's own page — so the window, the sort, the topic chips and the watch
  // statuses all go on applying, which a results page of its own could not do.
  const [searchChannel, setSearchChannel] = useState<string | null>(init.inChannel)
  // The other scope: the search confined to a library page (SEARCHABLE_PAGES).
  // Same idea — the box filters that page in place, under its window, sort and
  // filters. Holds the page it's confined to, null when unconfined.
  const [searchPage, setSearchPage] = useState<Page | null>(init.inPage)
  // Either scope: the box is filtering the page you're on, not searching.
  const searchScoped = !!searchChannel || !!searchPage
  // The page a search was started from, so the results page can still offer to
  // confine it back there (a library page has no id to outlive the trip the
  // way a channel's selectedChannelId does; a playlist's id does survive it).
  const [searchFrom, setSearchFrom] = useState<Page | null>(null)
  // True once we've pushed a /search history entry, so clearing the box can go
  // back() to the page (and its state) we were on before searching.
  const searchPushedRef = useRef(false)
  const [feed, setFeed] = useState<FeedResponse | null>(null)
  const [feedTotal, setFeedTotal] = useState(0)          // total ranked videos in the window
  const feedLoadedRef = useRef(0)                          // videos currently loaded (for bg refresh)
  const feedLoadingMoreRef = useRef(false)                 // guard against overlapping page fetches
  const [tags, setTags] = useState<TagInfo[]>([])
  const [selectedTags, setSelectedTags] = useState<string[]>(init.tags)
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(init.channelId)
  // Channel-page video-label filtering: the current channel's label vocabulary
  // (its sidebar chips) and the single selected label. Owned here because the
  // sidebar (which renders the chips) lives in App while ChannelPage does the
  // filtering. null vocab = not built yet.
  const [channelLabelVocab, setChannelLabelVocab] = useState<LabelCount[] | null>(null)
  const [channelLabelsBuilding, setChannelLabelsBuilding] = useState(false)
  const [channelHasTopics, setChannelHasTopics] = useState(false)
  const [selectedLabel, setSelectedLabel] = useState<string | null>(init.selectedLabel)
  // A channel you don't follow is shown straight off YouTube, in YouTube's own
  // lists; `channelBrowse` is which one. Our window, sorts and filters have
  // nothing to work on there, so they're put away while it's up.
  const [channelHeld, setChannelHeld] = useState(true)
  const [channelBrowse, setChannelBrowse] = useState<BrowseView>(init.browse)
  const browsing = page === 'channel' && !channelHeld
  const changeChannelBrowse = useCallback((v: BrowseView, replace = false) => {
    // Its URL follows by the ordinary filter sync; the entry is what back needs.
    if (!replace) {
      history.pushState(null, '', location.href)
      mainRef.current?.scrollTo({ top: 0 })
    }
    setChannelBrowse(v)
  }, [])
  const [loading, setLoading] = useState(true)
  // Every page's window + sort, at once. The page being shown reads `view`;
  // the others sit where you left them until you go back.
  const [views, setViews] = useState<Record<string, PageView>>(init.views)
  // The control bar belongs to whatever page is showing. Pages with no bar of
  // their own (search, playlists, a local folder) fall back to the feed's so
  // there's always something to read; nothing renders it for them.
  const view = views[page] ?? views.feed
  const setView = useCallback((patch: Partial<PageView>) => {
    setViews(v => ({ ...v, [page]: { ...v[page], ...patch } }))
  }, [page])
  const setAge = useCallback((age: TimeRange) => setView({ age }), [setView])
  const setSort = useCallback((sort: string) => setView({ sort }), [setView])
  /** Put one page back to its opening settings — what arriving at it means. */
  const resetView = useCallback((p: string) => {
    setViews(v => ({ ...v, [p]: { age: defaultRange(p), sort: defaultsFor(p).sort } }))
  }, [])
  // Videos ↔ Shorts: switches the feed / channel pages between long-form and
  // vertical short-form. Shorts live on a separate channel tab and rank very
  // differently, so they're a distinct browse mode rather than mixed in.
  // Persisted in the URL (?shorts=1) so a reload/shared link lands on the same mode.
  const [contentMode, setContentMode] = useState<'videos' | 'shorts'>(init.contentMode)

  // ── Watch Later ───────────────────────────────────────
  const [watchLater, setWatchLater] = useState<VideoItem[]>([])
  const watchLaterIds = useMemo(() => new Set(watchLater.map(v => v.youtube_id)), [watchLater])

  const fetchWatchLater = useCallback(async () => {
    try {
      const res = await apiFetch('/api/watch-later')
      if (res.ok) setWatchLater(await res.json())
    } catch { /* ignore */ }
  }, [])

  // Load from the backend on mount, migrating any legacy localStorage entries once.
  useEffect(() => {
    (async () => {
      try {
        const legacy = JSON.parse(localStorage.getItem('watch_later') || '[]')
        if (Array.isArray(legacy) && legacy.length > 0) {
          await Promise.all(legacy.map((v: VideoItem) =>
            apiFetch('/api/watch-later', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(v),
            }).catch(() => {})))
          localStorage.removeItem('watch_later')
        }
      } catch { /* ignore */ }
      fetchWatchLater()
    })()
  }, [fetchWatchLater])

  function toggleWatchLater(video: VideoItem) {
    const has = watchLater.some(v => v.youtube_id === video.youtube_id)
    // optimistic update, then sync to the backend
    setWatchLater(prev => has ? prev.filter(v => v.youtube_id !== video.youtube_id) : [video, ...prev])
    if (has) {
      apiFetch(`/api/watch-later/${video.youtube_id}`, { method: 'DELETE' }).catch(() => {})
    } else {
      apiFetch('/api/watch-later', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(video),
      }).catch(() => {})
    }
  }

  // ── Liked videos & ratings (two-way YouTube sync) ─────
  const [likedVideos, setLikedVideos] = useState<VideoItem[]>([])
  const [ratingsById, setRatingsById] = useState<Map<string, 'like' | 'dislike'>>(() => new Map())
  const [likedSyncedAt, setLikedSyncedAt] = useState<string | null>(null)
  const [likedSyncing, setLikedSyncing] = useState(false)
  const [likedWaiting, setLikedWaiting] = useState(false)
  const [likedError, setLikedError] = useState<string | null>(null)
  const likedPollRef = useRef<number | null>(null)

  const stopLikedPoll = useCallback(() => {
    if (likedPollRef.current !== null) {
      window.clearInterval(likedPollRef.current)
      likedPollRef.current = null
    }
  }, [])

  useEffect(() => stopLikedPoll, [stopLikedPoll])

  const fetchLiked = useCallback(async (): Promise<{ synced_at: string | null; last_error: string | null } | null> => {
    try {
      const [listRes, mapRes, statusRes] = await Promise.all([
        apiFetch('/api/likes'),
        apiFetch('/api/likes/map'),
        apiFetch('/api/likes/sync/status'),
      ])
      if (listRes.ok) setLikedVideos(await listRes.json())
      if (mapRes.ok) {
        const body = await mapRes.json()
        const next = new Map<string, 'like' | 'dislike'>()
        for (const [vid, r] of Object.entries(body?.ratings || {})) {
          if (r === 'like' || r === 'dislike') next.set(vid, r)
        }
        setRatingsById(next)
      }
      if (statusRes.ok) {
        const st = await statusRes.json()
        const syncedAt = typeof st.synced_at === 'string' ? st.synced_at : null
        const lastError = typeof st.last_error === 'string' && st.last_error ? st.last_error : null
        setLikedSyncedAt(syncedAt)
        return { synced_at: syncedAt, last_error: lastError }
      }
      return null
    } catch {
      return null
    }
  }, [])

  useEffect(() => { void fetchLiked() }, [fetchLiked])

  useEffect(() => {
    if (page === 'liked') void fetchLiked()
  }, [page, fetchLiked])

  const rateVideo = useCallback((video: VideoItem, rating: 'like' | 'dislike' | 'none') => {
    const vid = video.youtube_id
    setRatingsById((prev) => {
      const next = new Map(prev)
      if (rating === 'none') next.delete(vid)
      else next.set(vid, rating)
      return next
    })
    setLikedVideos((prev) => {
      const without = prev.filter((v) => v.youtube_id !== vid)
      if (rating !== 'like') return without
      return [{ ...video, created_at: new Date().toISOString() }, ...without]
    })
    apiFetch(`/api/likes/${vid}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rating,
        title: video.title,
        channel_id: video.channel_id,
        channel_name: video.channel_name,
        channel_thumbnail: video.channel_thumbnail || '',
        thumbnail_url: video.thumbnail_url,
        duration_seconds: video.duration_seconds,
        published_at: video.published_at,
        view_count: video.view_count,
        like_count: video.like_count,
        is_short: Boolean(video.is_short),
        score: video.score,
      }),
    }).catch(() => {})
  }, [])

  const syncLikedVideos = useCallback(async () => {
    if (likedSyncing) return
    stopLikedPoll()
    setLikedSyncing(true)
    setLikedWaiting(false)
    setLikedError(null)

    if (hasHomeSync()) {
      const reply = await requestExtensionLikesSync()
      if (reply.ok) {
        await fetchLiked()
        setLikedSyncing(false)
        return
      }
      setLikedError(reply.error || t('Could not reach the Chrome extension. Make sure Chrome is open with YT Feed companion reloaded.'))
      setLikedSyncing(false)
      return
    }

    const prevSyncedAt = likedSyncedAt
    try {
      const req = await apiFetch('/api/likes/sync/request', { method: 'POST' })
      if (!req.ok) throw new Error(`HTTP ${req.status}`)
    } catch {
      setLikedError(t('Could not reach the Chrome extension. Make sure Chrome is open with YT Feed companion reloaded.'))
      setLikedSyncing(false)
      return
    }

    setLikedWaiting(true)
    const startedAt = Date.now()
    likedPollRef.current = window.setInterval(async () => {
      const got = await fetchLiked()
      if (got && got.synced_at && got.synced_at !== prevSyncedAt) {
        stopLikedPoll()
        setLikedWaiting(false)
        setLikedSyncing(false)
        return
      }
      if (got?.last_error) {
        stopLikedPoll()
        setLikedWaiting(false)
        setLikedSyncing(false)
        setLikedError(got.last_error)
        return
      }
      if (Date.now() - startedAt > 65_000) {
        stopLikedPoll()
        setLikedWaiting(false)
        setLikedSyncing(false)
        setLikedError(t('Could not reach the Chrome extension. Make sure Chrome is open with YT Feed companion reloaded.'))
      }
    }, 2000)
  }, [likedSyncing, likedSyncedAt, stopLikedPoll, fetchLiked])

  // ── Hidden channels (excluded from the home feed) ─────
  // Server-side now (syncs across devices); the feed query already excludes them.
  const [hiddenChannels, setHiddenChannels] = useState<Set<string>>(new Set())
  // When on, hidden channels' videos are shown in the feed anyway (a temporary peek).
  const [showHidden, setShowHidden] = useState(init.showHidden)
  // "Show only what I've had summarised." The two server-paged lists send it as
  // a query param; the rest are filtered here against the same map the cards
  // read for their badge.
  const [summarisedOnly, setSummarisedOnly] = useState(init.summarised)
  const summarisedIds = useSummarisedIds()
  const [summaryFeed, setSummaryFeed] = useState<SummaryFeedItem[]>([])
  const [summaryFeedLoading, setSummaryFeedLoading] = useState(false)
  const [focusSummary, setFocusSummary] = useState<{ videoId: string; seq: number } | null>(null)
  const fetchSummaryFeed = useCallback(async () => {
    setSummaryFeedLoading(true)
    try {
      const res = await apiFetch('/api/summaries/feed')
      if (res.ok) {
        const body = await res.json()
        setSummaryFeed(Array.isArray(body?.items) ? body.items : [])
      }
    } catch { /* ignore transient fetch errors */ } finally {
      setSummaryFeedLoading(false)
    }
  }, [])
  useEffect(() => { void fetchSummaryFeed() }, [fetchSummaryFeed])
  useEffect(() => {
    if (page === 'summaries') void fetchSummaryFeed()
  }, [page, fetchSummaryFeed])
  // Refresh when a background summary finishes or after closing the watch overlay
  // (where an Ask AI summary may have been written).
  useEffect(() => {
    if (summarisedIds.size > 0) void fetchSummaryFeed()
  }, [summarisedIds.size, fetchSummaryFeed])
  const prevWatchIdRef = useRef<string | null>(selectedVideoId)
  useEffect(() => {
    if (prevWatchIdRef.current && !selectedVideoId) {
      void fetchSummaryFeed()
    }
    prevWatchIdRef.current = selectedVideoId
  }, [selectedVideoId, fetchSummaryFeed])
  // The length buckets, split the same way: a query param on the two paged
  // lists, filtered here on the rest. One selection for every page, unlike the
  // watch statuses — "I have twenty minutes" is about you, not about the list
  // you happen to be looking at.
  const [lengths, setLengths] = useState<string[]>(init.lengths)
  const toggleLength = useCallback((value: string) => {
    setLengths(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])
  }, [])
  // Shorts mode hides the buckets (see pageFilters), so they have to stop
  // FILTERING too — a filter still in force with no chip on screen to show it
  // or turn it off is the one thing the sidebar's rules exist to prevent. The
  // selection itself is only set aside, not cleared: switching back to Videos
  // finds the chips as you left them, and the URL never stopped carrying them.
  //
  // The three lists that obey the mode read this; Watch Later, Imported and a
  // playlist go on reading `lengths`, having no Videos/Shorts split to obey.
  const modeLengths = useMemo(
    () => (contentMode === 'shorts' ? [] : lengths),
    [contentMode, lengths])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      // One-time migration of the old browser-local hidden list, then forget it.
      try {
        const legacy = localStorage.getItem('hidden_channels')
        if (legacy !== null) {
          const ids: string[] = JSON.parse(legacy) || []
          if (ids.length > 0) {
            await apiFetch('/api/hidden-channels/import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ channel_ids: ids }),
            })
          }
          localStorage.removeItem('hidden_channels')
        }
      } catch { /* ignore malformed legacy data */ }
      try {
        const res = await apiFetch('/api/hidden-channels')
        const data = await res.json()
        if (!cancelled) setHiddenChannels(new Set<string>(data.channel_ids ?? []))
      } catch { /* leave empty on failure */ }
    })()
    return () => { cancelled = true }
  }, [])

  // From the video-card menu: hide the channel from the home feed (optimistic).
  function hideChannel(channelId: string) {
    if (hiddenChannels.has(channelId)) return
    setHiddenChannels(prev => { const next = new Set(prev); next.add(channelId); return next })
    apiFetch(`/api/hidden-channels/${channelId}`, { method: 'POST' }).catch(() => {})
  }
  // From the Channels page: flip a channel's hidden state (optimistic).
  function toggleHiddenChannel(channelId: string) {
    const wasHidden = hiddenChannels.has(channelId)
    setHiddenChannels(prev => {
      const next = new Set(prev)
      wasHidden ? next.delete(channelId) : next.add(channelId)
      return next
    })
    apiFetch(`/api/hidden-channels/${channelId}`, { method: wasHidden ? 'DELETE' : 'POST' }).catch(() => {})
  }

  // ── Playlists (server-side) ───────────────────────────
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([])
  const fetchPlaylists = useCallback(async () => {
    try {
      const res = await apiFetch('/api/playlists')
      if (res.ok) setPlaylists(await res.json())
    } catch { /* ignore */ }
  }, [])
  useEffect(() => { fetchPlaylists() }, [fetchPlaylists])
  // A video card's save-to-playlist panel fires this when it changes anything.
  useEffect(() => {
    const h = () => fetchPlaylists()
    window.addEventListener('playlists-changed', h)
    return () => window.removeEventListener('playlists-changed', h)
  }, [fetchPlaylists])

  const deletePlaylist = useCallback(async (id: number) => {
    setPlaylists(prev => prev.filter(p => p.id !== id))
    try { await apiFetch(`/api/playlists/${id}`, { method: 'DELETE' }) } catch { /* ignore */ }
    fetchPlaylists()
    loadPlaylistMemberships()
  }, [fetchPlaylists])

  // ── Downloads (server-side offline library) ───────────
  const [downloads, setDownloads] = useState<DownloadItem[]>([])
  const downloadIds = useMemo(() => new Set(downloads.map(d => d.youtube_id)), [downloads])
  // Only 'ready' has a playable file on disk — a queued or failed download has a
  // row but nothing to serve, so the watch page must still use the embed.
  const readyDownloadIds = useMemo(
    () => new Set(downloads.filter(d => d.status === 'ready').map(d => d.youtube_id)),
    [downloads],
  )

  // Whether the list has come back at least once. The watch overlay waits for
  // this before picking a player, so a cold load of /watch/:id can't decide
  // "not downloaded" from a list that simply hasn't arrived yet. A failed fetch
  // still counts as an answer — the overlay falls back to the embed.
  const [downloadsKnown, setDownloadsKnown] = useState(false)

  const fetchDownloads = useCallback(async () => {
    try {
      const res = await apiFetch('/api/downloads')
      if (res.ok) setDownloads(await res.json())
    } catch { /* ignore */ }
    finally { setDownloadsKnown(true) }
  }, [])

  useEffect(() => { fetchDownloads() }, [fetchDownloads])

  // Poll while anything is still downloading so the library updates to "ready".
  useEffect(() => {
    if (!downloads.some(d => d.status === 'downloading')) return
    const id = setInterval(fetchDownloads, 2000)
    return () => clearInterval(id)
  }, [downloads, fetchDownloads])

  const startDownload = useCallback(async (video: {
    youtube_id: string; title: string; channel_id: string
    channel_name?: string; channel_thumbnail?: string
    thumbnail_url: string; duration_seconds: number
    published_at?: string; view_count?: number; like_count?: number; score?: number
  }) => {
    const meta = {
      youtube_id: video.youtube_id, title: video.title, channel_id: video.channel_id,
      channel_name: video.channel_name || '', channel_thumbnail: video.channel_thumbnail || '',
      thumbnail_url: video.thumbnail_url,
      duration_seconds: video.duration_seconds, published_at: video.published_at || '',
      view_count: video.view_count || 0, like_count: video.like_count || 0, score: video.score || 0,
    }
    // optimistic: show it immediately as downloading
    setDownloads(prev => prev.some(d => d.youtube_id === video.youtube_id) ? prev
      : [{ ...meta, status: 'downloading', error: '', filesize: 0, created_at: new Date().toISOString() }, ...prev])
    try {
      await apiFetch('/api/downloads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta),
      })
    } catch { /* ignore */ }
    fetchDownloads()
  }, [fetchDownloads])

  // Optimistic, then undoable: the row leaves at once and the toast offers it
  // back (lib/undo.ts), which for a download means fetching the file again.
  const deleteDownload = useCallback(async (videoId: string) => {
    setDownloads(prev => prev.filter(d => d.youtube_id !== videoId))
    await undoable.deleteDownload(videoId, fetchDownloads)
  }, [fetchDownloads])

  // ── Imported videos ───────────────────────────────────
  // Videos added by pasting a link, from channels you don't follow. They live in
  // their own table server-side (the feed only ever queries subscribed channels),
  // but arrive shaped like feed videos so the same cards and actions apply.
  const [imported, setImported] = useState<VideoItem[]>([])
  const [importOpen, setImportOpen] = useState(false)

  const fetchImported = useCallback(async () => {
    try {
      const res = await apiFetch('/api/imported')
      if (res.ok) setImported(await res.json())
    } catch { /* ignore */ }
  }, [])

  useEffect(() => { fetchImported() }, [fetchImported])

  const importVideos = useCallback(async (urls: string): Promise<ImportResult> => {
    const res = await apiFetch('/api/imported', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }),
    })
    const data: ImportResult = await res.json()
    if (data.added?.length) await fetchImported()
    return { added: data.added ?? [], skipped: data.skipped ?? [], failed: data.failed ?? [] }
  }, [fetchImported])

  const removeImported = useCallback(async (video: VideoItem) => {
    setImported(prev => prev.filter(v => v.youtube_id !== video.youtube_id))
    await undoable.removeImported(video.youtube_id, fetchImported)
  }, [fetchImported])

  // ── YouTube Home feed ─────────────────────────────────
  // Personalized recommendations synced from the user's signed-in YouTube
  // homepage by the companion Chrome extension.
  const [youtubeHome, setYoutubeHome] = useState<VideoItem[]>([])
  const [youtubeHomeSyncedAt, setYoutubeHomeSyncedAt] = useState<string | null>(null)
  const [youtubeHomeSyncing, setYoutubeHomeSyncing] = useState(false)
  const [youtubeHomeWaiting, setYoutubeHomeWaiting] = useState(false)
  const [youtubeHomeError, setYoutubeHomeError] = useState<string | null>(null)
  const youtubeHomePollRef = useRef<number | null>(null)

  const stopYouTubeHomePoll = useCallback(() => {
    if (youtubeHomePollRef.current !== null) {
      window.clearInterval(youtubeHomePollRef.current)
      youtubeHomePollRef.current = null
    }
  }, [])

  useEffect(() => stopYouTubeHomePoll, [stopYouTubeHomePoll])

  const fetchYouTubeHome = useCallback(async (): Promise<{ videos: VideoItem[]; synced_at: string | null; last_error: string | null } | null> => {
    try {
      const res = await apiFetch('/api/youtube-home')
      if (!res.ok) return null
      const data = await res.json()
      const videos: VideoItem[] = Array.isArray(data.videos) ? data.videos : []
      const syncedAt: string | null = typeof data.synced_at === 'string' ? data.synced_at : null
      const lastError: string | null = typeof data.last_error === 'string' ? data.last_error : null
      setYoutubeHome(videos)
      setYoutubeHomeSyncedAt(syncedAt)
      return { videos, synced_at: syncedAt, last_error: lastError }
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    if (page === 'youtubehome') void fetchYouTubeHome()
  }, [page, fetchYouTubeHome])

  const refreshYouTubeHome = useCallback(async () => {
    if (youtubeHomeSyncing) return
    stopYouTubeHomePoll()
    setYoutubeHomeSyncing(true)
    setYoutubeHomeWaiting(false)
    setYoutubeHomeError(null)

    // In Chrome with the companion extension loaded on this tab, sync directly
    // through marker.js for an immediate round-trip.
    if (hasHomeSync()) {
      const reply = await requestExtensionHomeSync()
      if (reply.ok) {
        await fetchYouTubeHome()
        setYoutubeHomeSyncing(false)
        return
      }
      setYoutubeHomeError(reply.error || t('Could not reach the Chrome extension. Make sure Chrome is open with YT Feed companion reloaded.'))
      setYoutubeHomeSyncing(false)
      return
    }

    // Outside Chrome (e.g. the Mac app), post a refresh request that the Chrome
    // extension's background worker picks up, then poll for the new snapshot.
    const prevSyncedAt = youtubeHomeSyncedAt
    try {
      const req = await apiFetch('/api/youtube-home/refresh-request', { method: 'POST' })
      if (!req.ok) throw new Error(`HTTP ${req.status}`)
    } catch {
      setYoutubeHomeError(t('Could not reach the Chrome extension. Make sure Chrome is open with YT Feed companion reloaded.'))
      setYoutubeHomeSyncing(false)
      return
    }

    setYoutubeHomeWaiting(true)
    const startedAt = Date.now()
    youtubeHomePollRef.current = window.setInterval(async () => {
      const got = await fetchYouTubeHome()
      if (got && got.synced_at && got.synced_at !== prevSyncedAt) {
        stopYouTubeHomePoll()
        setYoutubeHomeWaiting(false)
        setYoutubeHomeSyncing(false)
        return
      }
      if (got?.last_error) {
        stopYouTubeHomePoll()
        setYoutubeHomeWaiting(false)
        setYoutubeHomeSyncing(false)
        setYoutubeHomeError(got.last_error)
        return
      }
      if (Date.now() - startedAt > 65_000) {
        stopYouTubeHomePoll()
        setYoutubeHomeWaiting(false)
        setYoutubeHomeSyncing(false)
        setYoutubeHomeError(t('Could not reach the Chrome extension. Make sure Chrome is open with YT Feed companion reloaded.'))
      }
    }, 2000)
  }, [youtubeHomeSyncing, youtubeHomeSyncedAt, stopYouTubeHomePoll, fetchYouTubeHome])

  // ── Local folders ─────────────────────────────────────
  // A directory on the backend's machine, listed as a feed. The folder's videos
  // live here rather than in the folder page so the watch overlay can read the
  // same list (its up-next column) and a position written by the player shows up
  // on the grid behind it.
  const [localFolders, setLocalFolders] = useState<LocalFolder[]>([])
  const [localFolderId, setLocalFolderId] = useState<number | null>(init.localFolderId)
  const [localFolderMeta, setLocalFolderMeta] = useState<LocalFolder | null>(null)
  const [localVideos, setLocalVideos] = useState<LocalVideo[]>([])
  const [localScanning, setLocalScanning] = useState(false)
  const [localLoading, setLocalLoading] = useState(false)
  const [selectedLocalVideoId, setSelectedLocalVideoId] = useState<string | null>(init.localVideoId)

  const fetchLocalFolders = useCallback(async () => {
    setLocalFolders(await fetchFolders())
  }, [])
  useEffect(() => { fetchLocalFolders() }, [fetchLocalFolders])

  // Load the open folder. `rescan` walks the directory first (the files are the
  // source of truth); the poll below re-reads without walking.
  const localReqSeqRef = useRef(0)
  const localAbortRef = useRef<AbortController | null>(null)
  const loadLocalVideos = useCallback(async (folderId: number, rescan = true) => {
    localAbortRef.current?.abort()
    const controller = new AbortController()
    localAbortRef.current = controller
    const seq = ++localReqSeqRef.current
    try {
      const data = await fetchFolderVideos(folderId, rescan, controller.signal)
      if (seq !== localReqSeqRef.current || controller.signal.aborted || !data) return
      setLocalFolderMeta(data.folder)
      setLocalVideos(data.videos)
      setLocalScanning(data.scanning)
    } catch {
      // Aborted or failed; apiFetch already surfaced non-abort errors.
    } finally {
      if (localAbortRef.current === controller) localAbortRef.current = null
    }
  }, [])

  useEffect(() => {
    if (localFolderId === null) {
      localReqSeqRef.current += 1
      localAbortRef.current?.abort()
      return
    }
    let cancelled = false
    setLocalLoading(true)
    setLocalVideos([])
    ;(async () => {
      await loadLocalVideos(localFolderId)
      if (!cancelled) setLocalLoading(false)
    })()
    return () => {
      cancelled = true
      localReqSeqRef.current += 1
      localAbortRef.current?.abort()
    }
  }, [localFolderId, loadLocalVideos])

  // Durations are measured in the background (reading a file on a cloud-synced
  // drive streams it down), so poll until the backend says it's finished.
  useEffect(() => {
    if (localFolderId === null || !localScanning) return
    const id = setInterval(() => loadLocalVideos(localFolderId, false), 3000)
    return () => clearInterval(id)
  }, [localFolderId, localScanning, loadLocalVideos])

  const addLocalFolderPath = useCallback(async (path: string) => {
    const err = await addLocalFolder(path)
    if (!err) await fetchLocalFolders()
    return err
  }, [fetchLocalFolders])

  const removeLocalFolder = useCallback(async (folderId: number) => {
    setLocalFolders(prev => prev.filter(f => f.id !== folderId))
    try { await apiFetch(`/api/local/folders/${folderId}`, { method: 'DELETE' }) } catch { /* ignore */ }
    fetchLocalFolders()
  }, [fetchLocalFolders])

  const selectedLocalVideo = useMemo(
    () => localVideos.find(v => v.id === selectedLocalVideoId) ?? null,
    [localVideos, selectedLocalVideoId],
  )

  // ── Watch history ─────────────────────────────────────
  // Where you got to in every video you've opened. Feeds three things: the
  // History page, the resume bar drawn on every card, and the watch page's
  // "continue where you left off". Written by WatchPage while a video plays.
  const [watchHistory, setWatchHistory] = useState<HistoryItem[]>([])

  const fetchHistory = useCallback(async () => {
    try {
      const res = await apiFetch('/api/history', { quiet: true })
      if (res.ok) setWatchHistory(await res.json())
    } catch { /* ignore */ }
  }, [])

  // Load on mount, and again every time the watch overlay closes — that's when
  // a position has just changed, and it's what makes the card behind it show
  // its new resume bar immediately.
  useEffect(() => { if (!selectedVideoId) fetchHistory() }, [selectedVideoId, fetchHistory])

  // Card lookup: every grid gets this one map rather than the whole list.
  const progressById = useMemo(
    () => new Map<string, WatchProgress>(
      watchHistory.map(h => [h.youtube_id, { position_seconds: h.position_seconds, watched: h.watched }])
    ),
    [watchHistory]
  )

  const removeHistory = useCallback(async (video: VideoItem) => {
    setWatchHistory(prev => prev.filter(v => v.youtube_id !== video.youtube_id))
    await undoable.removeHistory(video.youtube_id, fetchHistory)
  }, [fetchHistory])

  // ── YouTube API token health (reminder to re-auth) ────
  const [tokenBad, setTokenBad] = useState(false)
  const [tokenNoticeDismissed, setTokenNoticeDismissed] = useState(
    () => sessionStorage.getItem('yt_token_notice_dismissed') === '1'
  )
  const checkToken = useCallback((force = false) => {
    apiFetch(`/api/youtube-token${force ? '?force=1' : ''}`, { quiet: true })
      .then(r => r.json())
      .then(d => setTokenBad(d && d.ok === false))
      .catch(() => {})
  }, [])
  useEffect(() => {
    checkToken()
    // Re-check when returning to the tab — clears the banner right after re-auth.
    const onFocus = () => checkToken(true)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [checkToken])

  // Reset the channel-label chips whenever the viewed channel changes, so one
  // channel's topics never leak onto another's sidebar. The *selection* is
  // cleared by the navigation itself (selectChannel / setPage), not here —
  // otherwise this would wipe a `?label=` restored from the URL on a cold load.
  useEffect(() => {
    setChannelLabelVocab(null)
    setChannelLabelsBuilding(false)
    setChannelHasTopics(false)
  }, [selectedChannelId])

  // ── Sidebar state ─────────────────────────────────────
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const mainRef = useRef<HTMLElement>(null)
  const topbarRef = useRef<HTMLDivElement>(null)

  // ── Mobile detection ──────────────────────────────────
  const [isMobile, setIsMobile] = useState(() => matchMedia('(max-width: 767px)').matches)
  useEffect(() => {
    const mq = matchMedia('(max-width: 767px)')
    const handler = (e: MediaQueryListEvent) => {
      setIsMobile(e.matches)
      if (!e.matches) setTopbarPinned(true)
    }
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  // Measure topbar height so <main> can pad below it when fixed on mobile.
  const [topbarHeight, setTopbarHeight] = useState(0)
  useEffect(() => {
    const el = topbarRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setTopbarHeight(el.offsetHeight))
    ro.observe(el)
    setTopbarHeight(el.offsetHeight)
    return () => ro.disconnect()
  }, [])

  const [topbarPinned, setTopbarPinned] = useState(true)

  // ── Topbar hide-on-scroll (mobile only) ───────────────
  // Topbar is position:fixed on mobile so hiding/showing it never changes
  // <main>'s dimensions — no scrollTop clamping, no layout-driven jitter.
  useEffect(() => {
    const el = mainRef.current
    if (!el) return
    let lastY = 0
    const onScroll = () => {
      if (!matchMedia('(max-width: 767px)').matches) return
      const y = el.scrollTop
      if (y <= 10) {
        setTopbarPinned(true)
      } else if (y > lastY + 4) {
        setTopbarPinned(false)
      } else if (y < lastY - 4) {
        setTopbarPinned(true)
      }
      lastY = y
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  // ── URL sync ──────────────────────────────────────────
  // (currentPath / syncUrl live further down — they read the watch-status state,
  // which is declared with the rest of the filtering below.)

  // Listen for browser back/forward
  useEffect(() => {
    const onPop = () => {
      const p = parsePath()
      if (p.videoId) {
        // Show/keep the watch overlay; the underlying page stays mounted and
        // untouched (no scroll reset, no refetch).
        setSelectedVideo(null)  // refetch metadata by id
        setSelectedVideoId(p.videoId)
        setStartAt(p.startAt)
        overlayOpenRef.current = true
        return
      }
      if (p.localVideoId) {
        // Same arrangement for a local folder's video (see parsePath).
        setSelectedLocalVideoId(p.localVideoId)
        if (p.localFolderId !== null) setLocalFolderId(p.localFolderId)
        overlayOpenRef.current = true
        return
      }
      if (overlayOpenRef.current) {
        // Just closing the overlay onto the page we came from — it's already
        // correct and mounted, so leave its scroll and data exactly as they were.
        overlayOpenRef.current = false
        setSelectedVideoId(null)
        setSelectedVideo(null)
        setSelectedLocalVideoId(null)
        return
      }
      // A genuine page navigation (back/forward between real pages): rebuild
      // every filter from the URL, the same mapping a cold load uses.
      const s = stateFromUrl()
      // The URL we're going to has no video in it, so any overlay still open is
      // one we're leaving rather than closing — reached by refreshing on a video
      // and pressing back, where there was no page behind it to close onto.
      setSelectedVideoId(null)
      setSelectedVideo(null)
      setPageRaw(s.page)
      setSearchInput(s.q)
      setSearchMode(s.searchMode)
      setSearchChannel(s.inChannel)
      setSearchPage(s.inPage)
      setSelectedChannelId(s.channelId)
      setSelectedPlaylistId(s.playlistId)
      setLocalFolderId(s.localFolderId)
      setSelectedLocalVideoId(null)
      setSelectedTags(s.tags)
      setViews(s.views)
      setContentMode(s.contentMode)
      setShowHidden(s.showHidden)
      setSummarisedOnly(s.summarised)
      setLengths(s.lengths)
      setWatchStatuses(s.watchStatuses)
      setChannelWatchStatuses(s.channelWatchStatuses)
      setPlaylistWatchStatuses(s.playlistWatchStatuses)
      setLikedWatchStatuses(s.likedWatchStatuses)
      setSummariesWatchStatuses(s.summariesWatchStatuses)
      setHistoryWatchStatuses(s.historyWatchStatuses)
      setSelectedLabel(s.selectedLabel)
      setChannelBrowse(s.browse)
      mainRef.current?.scrollTo({ top: 0 })
      setTopbarPinned(true)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // A card was opened (VideoCard dispatches 'app:watch' rather than drilling a
  // nav callback through every feed surface). openWatch only calls stable
  // setters, so capturing it once is fine.
  useEffect(() => {
    const onWatch = (e: Event) => openWatch((e as CustomEvent<VideoItem>).detail)
    window.addEventListener('app:watch', onWatch)
    return () => window.removeEventListener('app:watch', onWatch)
  }, [])

  // Opened by id rather than by card — today, a notification about a summary
  // that finished. We have no VideoItem to hand over, which is fine: that's the
  // cold-load path, and WatchPage fetches by id.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const { videoId, panel } = (e as CustomEvent<{ videoId: string; panel?: 'transcript' | 'ask' }>).detail
      history.pushState(null, '', `/watch/${videoId}`)
      setSelectedVideo(null)
      setSelectedVideoId(videoId)
      setStartAt(null)
      setWatchPanel(panel ?? null)
      overlayOpenRef.current = true
    }
    const onOpenSummary = (e: Event) => {
      const { videoId } = (e as CustomEvent<{ videoId: string }>).detail
      overlayOpenRef.current = false
      setSelectedVideoId(null)
      setSelectedVideo(null)
      setSelectedLocalVideoId(null)
      setSearchPage(null)
      setSearchChannel(null)
      history.pushState(null, '', '/summaries')
      setPageRaw('summaries')
      setFocusSummary({ videoId, seq: Date.now() })
      void fetchSummaryFeed()
    }
    window.addEventListener('app:open-video', onOpen)
    window.addEventListener('app:open-summary', onOpenSummary)
    return () => {
      window.removeEventListener('app:open-video', onOpen)
      window.removeEventListener('app:open-summary', onOpenSummary)
    }
  }, [fetchSummaryFeed])

  // The bell and the cards' summary labels are both server state that changes
  // without us asking, so both start their own polling once, here.
  useEffect(() => {
    startNotificationPolling()
    loadSummaries()
    loadPlaylistMemberships()
    loadCardNotes()
  }, [])

  // ── Auto-refresh via Page Visibility API ────────────────
  const lastFetchRef = useRef(Date.now())
  const visibilityTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh

  const startTimer = useCallback((interval: number) => {
    if (visibilityTimerRef.current) clearInterval(visibilityTimerRef.current)
    visibilityTimerRef.current = setInterval(() => {
      lastFetchRef.current = Date.now()
      refreshRef.current()
    }, interval)
  }, []) // stable: refresh is not in deps, it's called dynamically

  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        // Reactivated: check if overdue
        const elapsed = Date.now() - lastFetchRef.current
        if (elapsed > ACTIVE_INTERVAL) {
          lastFetchRef.current = Date.now()
          refreshRef.current()
        }
        startTimer(ACTIVE_INTERVAL)
      } else {
        // Went inactive
        startTimer(INACTIVE_INTERVAL)
      }
    }

    // Initial setup
    startTimer(document.visibilityState === 'visible' ? ACTIVE_INTERVAL : INACTIVE_INTERVAL)
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      if (visibilityTimerRef.current) clearInterval(visibilityTimerRef.current)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [startTimer])

  // ── Data fetching ─────────────────────────────────────
  const [tagChannels, setTagChannels] = useState<Map<string, Set<string>>>(new Map())

  // Watch-status filter (sidebar). Global, like the tag selection — the feed
  // applies it server-side so paging stays honest; the already-loaded libraries
  // apply it themselves below.
  const [watchStatuses, setWatchStatuses] = useState<string[]>(init.watchStatuses)
  useEffect(() => {
    savePref(WATCH_STATUS_KEY, JSON.stringify(watchStatuses))
  }, [watchStatuses])
  const toggleWatchStatus = useCallback((value: string) => {
    setWatchStatuses(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])
  }, [])

  // History keeps its own selection rather than sharing the global one, which
  // hides watched videos — backwards on a page whose whole job is to list what
  // you've watched. It starts on its default — EMPTY (no filter) unless you've
  // picked one in Settings — and goes back to it on every navigation to the
  // page (see setPage): a filter you set last time is a surprise waiting for
  // you, and the useful default here is "show everything".
  // A reload is not a fresh visit, so `?watch=` in the URL still wins.
  const [historyWatchStatuses, setHistoryWatchStatuses] = useState<string[]>(init.historyWatchStatuses)
  const toggleHistoryWatchStatus = useCallback((value: string) => {
    setHistoryWatchStatuses(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])
  }, [])

  // A channel page filters its own list the same way, and likewise starts with
  // nothing selected — you open a channel to see what it has, not what's left of
  // it. Reset by each navigation to a channel, so one channel's filter doesn't
  // follow you to the next — but a reload of a `?watch=` URL keeps it.
  const [channelWatchStatuses, setChannelWatchStatuses] = useState<string[]>(init.channelWatchStatuses)
  const toggleChannelWatchStatus = useCallback((value: string) => {
    setChannelWatchStatuses(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])
  }, [])

  // A playlist too: you open one to see the set you put together, so it starts
  // with nothing selected, and each playlist you open starts over.
  const [playlistWatchStatuses, setPlaylistWatchStatuses] = useState<string[]>(init.playlistWatchStatuses)
  const togglePlaylistWatchStatus = useCallback((value: string) => {
    setPlaylistWatchStatuses(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])
  }, [])
  const [likedWatchStatuses, setLikedWatchStatuses] = useState<string[]>(init.likedWatchStatuses)
  const toggleLikedWatchStatus = useCallback((value: string) => {
    setLikedWatchStatuses(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])
  }, [])
  const [summariesWatchStatuses, setSummariesWatchStatuses] = useState<string[]>(init.summariesWatchStatuses)
  const toggleSummariesWatchStatus = useCallback((value: string) => {
    setSummariesWatchStatuses(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])
  }, [])

  // New defaults from Settings. Every page's view is live at once and kept
  // until you change it, so a page whose default moved is put back on it now —
  // otherwise the new default would only show after a reload. That includes
  // the feed's watch selection, the one Watch Later and Imported share. The
  // other watch selections reset on arrival and pick the new value up then.
  const applyPageDefaults = useCallback((overrides: unknown) => {
    const before = Object.fromEntries(DEFAULT_PAGES.map(p => [p, defaultsFor(p)]))
    setPageDefaultOverrides(overrides)
    for (const p of DEFAULT_PAGES) {
      const was = before[p], now = defaultsFor(p)
      if (was.age !== now.age || was.sort !== now.sort) resetView(p)
    }
    if (!sameSet(before.feed.watch, defaultsFor('feed').watch)) setWatchStatuses(defaultsFor('feed').watch)
  }, [resetView])

  // History obeys the same two global controls as the feed: the Videos/Shorts
  // toggle and the sidebar's tag selection. Both are applied client-side — the
  // list is already loaded, and it's small.
  // History windows by when you WATCHED something, which is the only date this
  // page is a record of — a video published years ago can have been watched an
  // hour ago, and that's exactly the row "past 1d" should keep.
  const visibleHistory = useMemo(() => {
    const shorts = contentMode === 'shorts'
    const byMode = watchHistory.filter(v => !!v.is_short === shorts)
    const byTime = filterByTime(byMode, views.history.age, v => v.watched_at)
    const byStatus = filterByWatchStatus(byTime, historyWatchStatuses, progressById)
    const byTag = filterByTags(byStatus, selectedTags, tags, tagChannels)
    const byLength = filterByLength(filterBySummarised(byTag, summarisedOnly, summarisedIds), modeLengths)
    return searchPage === 'history' ? filterByText(byLength, searchInput) : byLength
  }, [watchHistory, contentMode, views.history.age, selectedTags, tags, tagChannels,
    historyWatchStatuses, progressById, summarisedOnly, summarisedIds, modeLengths,
    searchPage, searchInput])

  // Imported videos take the global watch-status filter, like Watch Later, and
  // window by when they were imported. Tags don't apply — these come from
  // channels you don't follow, so none of them are tagged — and neither does the
  // Videos/Shorts toggle: it's one flat list.
  const visibleImported = useMemo(
    () => filterByText(filterByLength(
      filterBySummarised(
        filterByWatchStatus(
          filterByTime(imported, views.imported.age, v => v.created_at),
          watchStatuses, progressById,
        ),
        summarisedOnly, summarisedIds,
      ),
      lengths,
    ), searchPage === 'imported' ? searchInput : ''),
    [imported, views.imported.age, watchStatuses, progressById, summarisedOnly, summarisedIds, lengths,
      searchPage, searchInput],
  )

  // YouTube Home splits Videos and Shorts, windows by publish date, and shares
  // the global watch-status / summarised / length filters (no channel tags,
  // since recommendations come mostly from unsubscribed channels).
  const visibleYouTubeHome = useMemo(() => {
    const byMode = youtubeHome.filter(v => (contentMode === 'shorts' ? !!v.is_short : !v.is_short))
    return filterByText(filterByLength(
      filterBySummarised(
        filterByWatchStatus(
          filterByTime(byMode, views.youtubehome.age, v => v.published_at),
          watchStatuses, progressById,
        ),
        summarisedOnly, summarisedIds,
      ),
      modeLengths,
    ), searchPage === 'youtubehome' ? searchInput : '')
  }, [youtubeHome, contentMode, views.youtubehome.age, watchStatuses, progressById,
    summarisedOnly, summarisedIds, modeLengths, searchPage, searchInput])

  // Downloads window by when the file was fetched. No watch-status or tag
  // filter here: the page is the shelf of what's on disk.
  const visibleDownloads = useMemo(
    () => sortVideos(
      filterByText(
        filterByTime(downloads, views.downloads.age, d => d.created_at),
        searchPage === 'downloads' ? searchInput : '',
      ),
      views.downloads.sort,
    ),
    [downloads, views.downloads, searchPage, searchInput],
  )

  // ── URL sync (continued) ──────────────────────────────
  // The whole current view as a URL. Everything funnels through here, so a
  // navigation only has to name its page: this fills in that page's filters.
  const currentPath = useCallback(() => buildPath({
    page,
    channelId: selectedChannelId,
    playlistId: selectedPlaylistId,
    tags: selectedTags,
    age: view.age,
    sort: view.sort,
    shorts: contentMode === 'shorts',
    watch: page === 'channel' ? channelWatchStatuses
      : page === 'history' ? historyWatchStatuses
      : page === 'playlist' ? playlistWatchStatuses
      : page === 'liked' ? likedWatchStatuses
      : page === 'summaries' ? summariesWatchStatuses
      : watchStatuses,
    label: selectedLabel,
    showHidden,
    summarised: summarisedOnly,
    length: lengths,
    // Leftover text on a library page is just text until the scope is on;
    // writing it anyway would turn it into a search on the next reload.
    q: page in SEARCHABLE_PAGES && searchPage !== page ? '' : searchInput,
    searchMode,
    browse: channelBrowse,
  }), [page, selectedChannelId, selectedPlaylistId, selectedTags, view, contentMode,
    watchStatuses, channelWatchStatuses, historyWatchStatuses, playlistWatchStatuses, likedWatchStatuses, summariesWatchStatuses, selectedLabel,
    showHidden, summarisedOnly, lengths, searchInput, searchPage, searchMode, channelBrowse])

  // replaceState for reactive filter changes (tags, window, sort, …) — no new history entry
  const syncUrl = useCallback(() => {
    if (selectedVideoId || selectedLocalVideoId) return  // an overlay owns the URL
    if (page === 'localfolder') return  // /local/{id} is navigated directly
    const path = currentPath()
    if (location.pathname + location.search !== path) {
      history.replaceState(null, '', path)
    }
  }, [selectedVideoId, selectedLocalVideoId, page, currentPath])

  // Sync URL on filter state changes (replaceState — no new history entry)
  useEffect(() => { syncUrl() }, [syncUrl])

  // `?t=` is spent the moment the overlay has been handed it, so drop it from
  // the URL. Otherwise it outlives its usefulness: half an hour later a refresh
  // would jump back to the handoff point, when history has been recording where
  // you actually are the whole time. `startAt` stays in state — WatchPage reads
  // it once on mount, and this is only about what a reload would see.
  useEffect(() => {
    if (startAt === null || !selectedVideoId) return
    history.replaceState(null, '', `/watch/${selectedVideoId}`)
  }, [startAt, selectedVideoId])


  // Per-tag channel count that updates as tags are selected.
  // For tags in a group that already has selections, count uses the filter from
  // ALL OTHER groups only (so sibling tags show how many would match if chosen instead).
  // For tags in groups with no selections, count uses the full cross-group filter.
  const tagFilteredCounts = useMemo(() => {
    if (selectedTags.length === 0) return null

    // Counts follow the same split the filter does: inclusions constrain, and
    // exclusions are subtracted from whatever is left.
    const excludedNames = selectedTags.filter(isExcluded).map(tagName)
    const banAll = new Set(excludedNames.flatMap(n => [...(tagChannels.get(n) ?? [])]))
    // A crossed-out tag doesn't count itself out. Measured against its own ban
    // its number could only ever be 0, which is the one thing it can't usefully
    // say; measured against the others it says how many you're hiding, which is
    // what you'd want to know before clicking it back on.
    const banFor = (name: string) => (
      excludedNames.includes(name)
        ? new Set(excludedNames.filter(n => n !== name).flatMap(n => [...(tagChannels.get(n) ?? [])]))
        : banAll
    )
    const byGroup = new Map<string, string[]>()
    for (const t of selectedTags.filter(t => !isExcluded(t))) {
      const group = tags.find(x => x.name === t)?.group ?? '__ungrouped__'
      byGroup.set(group, [...(byGroup.get(group) ?? []), t])
    }

    const intersect = (sets: Set<string>[]): Set<string> =>
      sets.reduce<Set<string> | null>((acc, s) => acc === null ? s : new Set([...acc].filter(id => s.has(id))), null) ?? new Set()

    // Precompute "filter excluding group G" for each group that has selections
    const filterWithoutGroup = new Map<string, Set<string> | null>()
    for (const [excludeGroup] of byGroup) {
      const otherGroupSets = [...byGroup.entries()]
        .filter(([g]) => g !== excludeGroup)
        .map(([, groupTags]) => new Set(groupTags.flatMap(t => [...(tagChannels.get(t) ?? [])])))
      filterWithoutGroup.set(excludeGroup, otherGroupSets.length > 0 ? intersect(otherGroupSets) : null)
    }

    // Full cross-group filter (for tags in groups with no selections)
    const allGroupSets = [...byGroup.values()].map(groupTags =>
      new Set(groupTags.flatMap(t => [...(tagChannels.get(t) ?? [])]))
    )
    // No inclusions at all (exclusions only) means nothing constrains the base —
    // null rather than the empty set intersect() would hand back, which would
    // report every tag as matching zero channels.
    const fullFilter = allGroupSets.length === 0 ? null : intersect(allGroupSets)

    const counts = new Map<string, number>()
    for (const tag of tags) {
      const group = tag.group ?? '__ungrouped__'
      const tagIds = tagChannels.get(tag.name) ?? new Set<string>()
      const baseFilter = byGroup.has(group) ? filterWithoutGroup.get(group)! : fullFilter
      const banned = banFor(tag.name)
      const kept = [...tagIds].filter(id => (baseFilter === null || baseFilter.has(id)) && !banned.has(id))
      counts.set(tag.name, kept.length)
    }
    return counts
  }, [selectedTags, tags, tagChannels])

  const fetchTags = useCallback(async () => {
    try {
      const [tagsRes, channelsRes] = await Promise.all([
        apiFetch('/api/tags'),
        apiFetch('/api/tags/channels'),
      ])
      setTags(await tagsRes.json())
      const channelMap: Record<string, string[]> = await channelsRes.json()
      const reverse = new Map<string, Set<string>>()
      for (const [channelId, tagNames] of Object.entries(channelMap)) {
        for (const tag of tagNames) {
          if (!reverse.has(tag)) reverse.set(tag, new Set())
          reverse.get(tag)!.add(channelId)
        }
      }
      setTagChannels(reverse)
    } catch (e) {
      console.error('Failed to fetch tags:', e)
    }
  }, [])

  useEffect(() => { fetchTags() }, [fetchTags])

  // Warm the YouTube IFrame API shortly after mount so the first hover preview
  // doesn't also wait on that script download. Deferred so it doesn't compete
  // with the initial render / first feed fetch.
  useEffect(() => {
    const id = setTimeout(preloadYouTubeApi, 1500)
    return () => clearTimeout(id)
  }, [])

  // Fetch one page of the feed; append to the existing list unless replacing.
  // Named off `views.feed` rather than the page in front, so a sort chosen on
  // another page can't leak into the feed's query.
  const feedView = views.feed
  const feedSeqRef = useRef(0)
  const feedAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => { feedAbortRef.current?.abort() }, [])

  const fetchFeedPage = useCallback(async (offset: number, replace: boolean, size = FEED_PAGE_SIZE) => {
    if (replace) {
      feedAbortRef.current?.abort()
      feedLoadingMoreRef.current = false
    }
    const controller = new AbortController()
    feedAbortRef.current = controller
    const seq = ++feedSeqRef.current
    const params = new URLSearchParams({
      age: formatAge(feedView.age), sort: feedView.sort,
      shorts: String(contentMode === 'shorts'),
      offset: String(offset), limit: String(size),
    })
    if (selectedTags.length > 0) params.set('tags', selectedTags.join(','))
    if (watchStatuses.length > 0) params.set('watch', watchStatuses.join(','))
    if (showHidden) params.set('include_hidden', 'true')
    // Server-side, because the feed is paged: filtering the page here would
    // leave `total` promising videos that were then dropped.
    if (summarisedOnly) params.set('summarised', 'true')
    if (modeLengths.length > 0) params.set('length', modeLengths.join(','))
    try {
      const res = await apiFetch(`/api/tags/feed?${params}`, { signal: controller.signal })
      const data = await res.json()
      if (seq !== feedSeqRef.current || controller.signal.aborted) return
      setFeedTotal(data.total || 0)
      setFeed((prev) => {
        const existing = replace || !prev ? [] : prev.groups[0].videos
        return {
          categories: [],
          groups: [{ name: 'Feed', icon: '', sort_order: 0, videos: [...existing, ...(data.videos || [])] }],
          age: data.age,
        }
      })
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return
      throw err
    } finally {
      if (feedAbortRef.current === controller) feedAbortRef.current = null
    }
  }, [feedView, selectedTags, contentMode, showHidden, watchStatuses, summarisedOnly, modeLengths])

  const fetchFeed = useCallback(async (background = false) => {
    const mySeq = feedSeqRef.current + 1
    if (!background) {
      setLoading(true)
      setFeed(null)
      setFeedTotal(0)
    }
    try {
      // A background refresh re-fetches the pages already loaded (so a scrolled
      // list doesn't snap back to the first page); a fresh load starts at page 1.
      const size = background ? Math.max(FEED_PAGE_SIZE, feedLoadedRef.current) : FEED_PAGE_SIZE
      await fetchFeedPage(0, true, size)
    } catch (e) {
      console.error('Failed to fetch feed:', e)
    } finally {
      if (!background && feedSeqRef.current === mySeq) setLoading(false)
    }
  }, [fetchFeedPage])

  const loadMoreFeed = useCallback(async () => {
    if (feedLoadingMoreRef.current) return
    const current = feed?.groups[0]?.videos.length ?? 0
    if (current >= feedTotal) return
    const mySeq = feedSeqRef.current + 1
    feedLoadingMoreRef.current = true
    try {
      await fetchFeedPage(current, false)
    } catch (e) {
      console.error('Failed to load more:', e)
    } finally {
      if (feedSeqRef.current === mySeq) feedLoadingMoreRef.current = false
    }
  }, [feed, feedTotal, fetchFeedPage])

  useEffect(() => {
    if (page === 'feed') fetchFeed()
  }, [page, fetchFeed])

  // Track how many feed videos are loaded (used by background refresh).
  useEffect(() => { feedLoadedRef.current = feed?.groups[0]?.videos.length ?? 0 }, [feed])

  // ── Actions ───────────────────────────────────────────
  // pushState for explicit navigations (page/channel changes create a history entry)
  const setPage = useCallback((p: 'feed' | 'youtubehome' | 'channels' | 'channel' | 'watchlater' | 'liked' | 'summaries' | 'downloads' | 'playlists' | 'imported' | 'history' | 'local' | 'settings' | 'admin') => {
    if (p !== page) leavePresetRef.current()
    // Push the bare page path; the URL-sync effect appends that page's filters
    // (replaceState) once the state below has settled.
    // Settings from the sidebar is always its top layer, even from inside a section.
    history.pushState(null, '', p === 'settings' ? '/settings' : buildPath({ page: p, channelId: selectedChannelId, tags: selectedTags }))
    if (p === 'settings') window.dispatchEvent(new Event(SETTINGS_NAVIGATED))
    setPageRaw(p)
    setSelectedPlaylistId(null)
    mainRef.current?.scrollTo({ top: 0 })
    setTopbarPinned(true)
    // A scope belongs to the page you set it from; walking away drops it.
    setSearchChannel(null)
    setSearchPage(null)
    if (p !== 'channel') {
      setSelectedChannelId(null)
      setSelectedLabel(null)
      setChannelWatchStatuses(defaultsFor('channel').watch)
    }
    if (p === 'channel') resetView('channel')
    // Every visit to History starts on its default — see historyWatchStatuses.
    if (p === 'history') setHistoryWatchStatuses(defaultsFor('history').watch)
    if (p === 'liked') setLikedWatchStatuses(defaultsFor('liked').watch)
    if (p === 'local') { setLocalFolderId(null); setSelectedLocalVideoId(null) }
    if (p !== 'feed') setMobileMenuOpen(false)
  }, [selectedChannelId, selectedTags, page])

  // Search box: typing routes to the /search page; the URL tracks the query.
  const onSearchChange = useCallback((q: string) => {
    setSearchInput(q)
    // Confined to a channel: the box filters the page you're already on, and
    // the URL picks the text up through the ordinary filter sync. Clearing it
    // unfilters that page rather than ending a search session.
    if (searchScoped) return
    if (!q.trim()) {
      // Cleared the box.
      if (searchPushedRef.current) {
        // Still in the search session we pushed → return to the page (and state)
        // we searched from, via the popstate handler. Fall back to the feed if
        // there's nothing to return to (app opened directly on /search).
        searchPushedRef.current = false
        if (window.history.length > 1) {
          history.back()
        } else {
          setPageRaw('feed')
          history.replaceState(null, '', '/')
        }
      }
      // Otherwise we've already navigated to a result (e.g. a channel page); just
      // clear the leftover text and stay on that page — don't open a blank search.
      return
    }
    if (!searchPushedRef.current) {
      // Entering search: push one history entry so we can return to the current
      // page when the box is cleared. The ref guards against a second push if
      // several keystrokes land before the re-render.
      searchPushedRef.current = true
      setSearchFrom(page)
      history.pushState(null, '', buildPath({ page: 'search', q, searchMode }))
      setPageRaw('search')
      return
    }
    history.replaceState(null, '', buildPath({ page: 'search', q, searchMode }))
  }, [searchScoped, page, searchMode])

  const onSearchModeChange = useCallback((next: SearchMode) => {
    setSearchMode(next)
    if (next === 'youtube') {
      setSearchChannel(null)
      setSearchPage(null)
    }
    const q = searchInput.trim()
    if (!q) return
    if (page !== 'search') {
      searchPushedRef.current = true
      setSearchFrom(page)
      history.pushState(null, '', buildPath({ page: 'search', q: searchInput, searchMode: next }))
      setPageRaw('search')
    } else {
      history.replaceState(null, '', buildPath({ page: 'search', q: searchInput, searchMode: next }))
    }
  }, [searchInput, page])

  const onSearchSubmit = useCallback((q: string) => {
    setSearchSubmitSeq((n) => n + 1)
    if (searchScoped || !q.trim()) return
    if (page !== 'search') {
      searchPushedRef.current = true
      setSearchFrom(page)
      history.pushState(null, '', buildPath({ page: 'search', q, searchMode }))
      setPageRaw('search')
    } else {
      history.replaceState(null, '', buildPath({ page: 'search', q, searchMode }))
    }
  }, [searchScoped, page, searchMode])

  // Refocusing the box while it still holds a query returns to the results page
  // (the query now persists across navigation, so the text can outlive /search).
  const onSearchFocus = useCallback(() => {
    if (!searchInput.trim() || page === 'search' || searchScoped) return
    searchPushedRef.current = true
    setSearchFrom(page)
    history.pushState(null, '', buildPath({ page: 'search', q: searchInput, searchMode }))
    setPageRaw('search')
  }, [searchInput, page, searchScoped, searchMode])

  // Leaving the search page by any route (nav, channel open, browser back) ends
  // the search session, so the next search pushes a fresh returnable entry.
  useEffect(() => {
    if (page !== 'search') searchPushedRef.current = false
  }, [page])

  /** Confine the search to the channel on screen.
   *
   * The channel's OWN page is where a confined search lives — that's what keeps
   * the window, the sort, the topic chips and the watch statuses working on the
   * results — so doing this from the results page walks back to it, carrying
   * whatever is typed. */
  const scopeSearchToChannel = useCallback(() => {
    if (!selectedChannelId) return
    setSearchChannel(selectedChannelId)
    if (page !== 'channel') {
      searchPushedRef.current = false
      history.pushState(null, '', buildPath({
        page: 'channel', channelId: selectedChannelId, q: searchInput, tags: selectedTags,
      }))
      setPageRaw('channel')
      mainRef.current?.scrollTo({ top: 0 })
    }
  }, [selectedChannelId, searchInput, page, selectedTags])

  /** Widen back out to every channel you follow, keeping the query — which
   *  means the ordinary results page, since one channel's bar can't order
   *  another's videos. */
  const clearSearchScope = useCallback(() => {
    setSearchChannel(null)
    if (!searchInput.trim()) return
    searchPushedRef.current = true
    history.pushState(null, '', buildPath({ page: 'search', q: searchInput }))
    setPageRaw('search')
  }, [searchInput])

  /** Confine the search to a library page — that page itself, filtered, so its
   *  window, sort and sidebar filters go on applying. From the results page
   *  this walks back to the page carrying the query, as the channel scope
   *  walks back to the channel. */
  const scopeSearchToPage = useCallback((target: Page) => {
    setSearchPage(target)
    if (page !== target) {
      searchPushedRef.current = false
      history.pushState(null, '', buildPath({
        page: target, playlistId: selectedPlaylistId, q: searchInput, tags: selectedTags,
      }))
      setPageRaw(target)
      mainRef.current?.scrollTo({ top: 0 })
    }
  }, [searchInput, page, selectedTags, selectedPlaylistId])

  /** Widen back out to everything you follow, keeping the query. */
  const clearPageScope = useCallback(() => {
    const from = searchPage
    setSearchPage(null)
    if (!searchInput.trim()) return
    searchPushedRef.current = true
    setSearchFrom(from)
    history.pushState(null, '', buildPath({ page: 'search', q: searchInput }))
    setPageRaw('search')
  }, [searchInput, searchPage])

  // The channel page refetches whenever its query changes, so let typing settle
  // first — the same pause the results page takes before it searches.
  const [scopedQuery, setScopedQuery] = useState(searchInput)
  useEffect(() => {
    const id = setTimeout(() => setScopedQuery(searchInput), 200)
    return () => clearTimeout(id)
  }, [searchInput])

  // A library-page scope IS that page filtered, so any road off the page — a
  // channel link on a card, the sidebar, back — leaves it behind. Otherwise the
  // box would go on "filtering" a page that isn't there and typing would do
  // nothing at all.
  useEffect(() => {
    setSearchPage(sp => (sp && sp !== page ? null : sp))
  }, [page])

  // The Channels page is a list of channels and nothing else, so the box there
  // filters it by name from the first keystroke — no chip to press first. The
  // chip is still there to widen back out to a search across everything.
  useEffect(() => {
    if (page === 'channels') setSearchPage('channels')
  }, [page])

  // The library page a scope would confine to: the one on screen, or the one a
  // results page was reached from by typing there. A playlist needs its id to
  // still be in hand to go back to.
  const scopablePage: Page | null =
    page in SEARCHABLE_PAGES ? page
    : page === 'search' && searchFrom && searchFrom in SEARCHABLE_PAGES
      && (searchFrom !== 'playlist' || selectedPlaylistId != null) ? searchFrom
    : null

  // Is a search narrowing the channel page right now? Relevance is only on
  // offer while one is — it's Meilisearch's order for the query's hits.
  const searchingChannel = page === 'channel' && !browsing
    && searchChannel === selectedChannelId
    && scopedQuery.trim().length > 0

  // The same question for the Channels page, whose relevance is its own (see
  // match_channels on the server): how well a channel's name answers what you
  // typed.
  const searchingChannels = page === 'channels' && searchInput.trim().length > 0

  // The tab's title (lib/title.ts). A page that is one of many (a channel, a
  // playlist) names itself once it has loaded. A local folder's name is
  // already here. The feed is the app itself and claims nothing.
  useDocumentTitle(
    page === 'search' ? searchInput.trim() || t('Search')
      : page === 'localfolder' ? localFolderMeta?.name
      : PAGE_TITLES[page] && t(PAGE_TITLES[page]),
    page === 'localfolder' ? TITLE_RANK.item : TITLE_RANK.page,
  )

  useSearchSort(searchingChannel, 'channel', views.channel.sort, setViews)
  useSearchSort(searchingChannels, 'channels', views.channels.sort, setViews)

  function toggleTag(tag: string) {
    setSelectedTags(prev => setTagState(prev, tag, false))
  }

  function excludeTag(tag: string) {
    setSelectedTags(prev => setTagState(prev, tag, true))
  }

  /** Drop a tag from the selection whichever way it was set — what the × on a
   *  filter pill means, as against cycling it forward. */
  function clearTag(tag: string) {
    setSelectedTags(prev => prev.filter(t => tagName(t) !== tagName(tag)))
  }

  // Read-only reload for the auto-refresh timer. Scanning YouTube is now owned
  // by the backend scheduler, so the frontend only re-reads the locally-cached
  // feed to pick up whatever the last backend scan wrote — no scan is triggered.
  async function refresh() {
    lastFetchRef.current = Date.now()
    try {
      await fetchTags()
      if (page === 'feed') await fetchFeed(true)
    } catch (e) {
      console.error('Reload failed:', e)
    }
  }

  function selectChannel(channelId: string) {
    leavePresetRef.current()
    history.pushState(null, '', buildPath({ page: 'channel', channelId, tags: selectedTags }))
    setSelectedChannelId(channelId)
    setSearchChannel(null)
    setSelectedPlaylistId(null)
    setPageRaw('channel')
    resetView('channel')
    setChannelWatchStatuses(defaultsFor('channel').watch)
    setSelectedLabel(null)
    setChannelBrowse(BROWSE_DEFAULT)
    mainRef.current?.scrollTo({ top: 0 })
  }

  // Open one local folder's videos (a forward navigation, like a playlist).
  function selectLocalFolder(id: number) {
    history.pushState(null, '', `/local/${id}`)
    setLocalFolderId(id)
    setSelectedLocalVideoId(null)
    setPageRaw('localfolder')
    mainRef.current?.scrollTo({ top: 0 })
  }

  // Play a local video: an overlay over the folder page, which stays mounted
  // underneath (same contract as openWatch).
  function openLocalVideo(video: LocalVideo) {
    history.pushState(null, '', `/local/${video.folder_id}/${video.id}`)
    setSelectedLocalVideoId(video.id)
    overlayOpenRef.current = true
  }

  function selectPlaylist(id: number) {
    leavePresetRef.current()
    history.pushState(null, '', `/playlist/${id}`)
    setSelectedPlaylistId(id)
    setSearchPage(null)
    setPlaylistWatchStatuses(defaultsFor('playlist').watch)
    setPageRaw('playlist')
    mainRef.current?.scrollTo({ top: 0 })
  }

  // The channel page STAYS MOUNTED behind the watch overlay, so its filters are
  // still the ones in force — and if you narrowed that list to a topic, a
  // window, or the ones you haven't seen, the video offered at the end should
  // come from that list rather than from the whole channel. Every other surface
  // sends nothing and gets the plain next-in-time.
  const watchNextFilter = useMemo(() => {
    if (page !== 'channel' || !selectedChannelId) return ''
    const p = new URLSearchParams({ age: formatAge(views.channel.age) })
    if (selectedLabel) p.set('label', selectedLabel)
    if (channelWatchStatuses.length) p.set('watch', channelWatchStatuses.join(','))
    return p.toString()
  }, [page, selectedChannelId, views.channel.age, selectedLabel, channelWatchStatuses])

  // Open a video as a full-screen overlay (from a card's plain-click, via the
  // 'app:watch' event). We DON'T touch the underlying page or its scroll — it
  // stays mounted behind the overlay, so closing returns you exactly where you
  // were. We carry the VideoItem so the overlay renders instantly.
  function openWatch(
    video: VideoItem,
    opts?: { startAt?: number | null; panel?: 'transcript' | 'ask' | null },
  ) {
    const startSec = opts?.startAt != null && Number.isFinite(opts.startAt) && opts.startAt >= 0
      ? Math.floor(opts.startAt)
      : null
    const url = startSec != null ? `/watch/${video.youtube_id}?t=${startSec}` : `/watch/${video.youtube_id}`
    history.pushState(null, '', url)
    setSelectedVideo(video)
    setSelectedVideoId(video.youtube_id)
    setStartAt(startSec)
    setWatchPanel(opts?.panel ?? null)
    overlayOpenRef.current = true
  }

  // Clicking the channel from the watch overlay: close the overlay and navigate
  // to the channel page (a forward navigation).
  function selectChannelFromWatch(channelId: string) {
    overlayOpenRef.current = false
    setSelectedVideoId(null)
    setSelectedVideo(null)
    selectChannel(channelId)
  }

  function goHome() {
    history.pushState(null, '', buildPath({ page: 'feed', shorts: contentMode === 'shorts' }))
    setSelectedTags([])
    setWatchStatuses(defaultsFor('feed').watch)
    setSelectedChannelId(null)
    setSelectedPlaylistId(null)
    setSelectedLabel(null)
    setPageRaw('feed')
    resetView('feed')
    mainRef.current?.scrollTo({ top: 0 })
    setTopbarPinned(true)
    setMobileMenuOpen(false)
  }

  // Mac app navigation to homepage: Back with no prior history replaces in
  // place (so pressing Back again doesn't bounce back), while clicking the
  // tab-bar Home button pushes a history entry so Back can still return.
  useEffect(() => {
    const onNavHome = (e: Event) => {
      e.preventDefault()
      const replace = (e as CustomEvent<{ replace?: boolean }>).detail?.replace !== false
      overlayOpenRef.current = false
      setSelectedVideoId(null)
      setSelectedVideo(null)
      setSelectedLocalVideoId(null)
      setSelectedTags([])
      setWatchStatuses(defaultsFor('feed').watch)
      setSearchInput('')
      setSearchChannel(null)
      setSearchPage(null)
      setSelectedChannelId(null)
      setSelectedPlaylistId(null)
      setSelectedLabel(null)
      setPageRaw('feed')
      resetView('feed')
      if (replace) {
        history.replaceState(null, '', '/')
      } else if (window.location.pathname !== '/' || window.location.search !== '') {
        history.pushState(null, '', '/')
      }
      mainRef.current?.scrollTo({ top: 0 })
      setTopbarPinned(true)
      setMobileMenuOpen(false)
    }
    window.addEventListener('ytfeed:go-home', onNavHome)
    return () => window.removeEventListener('ytfeed:go-home', onNavHome)
  }, [resetView])

  function clearFilter() {
    setSelectedTags([])
  }

  // Which sidebar sections this page can actually use. Memoised because the
  // preset comparisons below key off it, and a fresh object every render would
  // recompute them every render.
  //
  // The Shorts mode is passed too, and not only to hide the chips: everything
  // about presets reads this, so a preset saved while in Shorts mode records
  // `length: null` — nothing to say — rather than the accident of whatever the
  // buckets were left at.
  const sidebarFilters = useMemo(
    // Browsing a channel you don't follow offers what the search page does: nothing.
    () => pageFilters(browsing ? 'search' : page, contentMode === 'shorts'),
    [page, contentMode, browsing])

  // ---- Saved filter presets -------------------------------------------------
  // A preset is a filter set with a name, and nothing else: no page, no sort,
  // no window. Clicking one applies it to whatever list is showing, skipping
  // the parts this page doesn't offer — which is what lets "unwatched, no
  // Shorts" be one preset rather than one per page.
  const [presets, setPresets] = useState<Preset[]>([])
  useEffect(() => { listPresets().then(setPresets) }, [])

  // The watch-status filter is per-page (History and a channel page keep their
  // own), so a preset reads and writes whichever one this page is showing.
  const pageWatch = page === 'history' ? historyWatchStatuses
    : page === 'channel' ? channelWatchStatuses
    : page === 'playlist' ? playlistWatchStatuses
    : page === 'liked' ? likedWatchStatuses
    : page === 'summaries' ? summariesWatchStatuses : watchStatuses
  const setPageWatch = page === 'history' ? setHistoryWatchStatuses
    : page === 'channel' ? setChannelWatchStatuses
    : page === 'playlist' ? setPlaylistWatchStatuses
    : page === 'liked' ? setLikedWatchStatuses
    : page === 'summaries' ? setSummariesWatchStatuses : setWatchStatuses
  // History has no "unwatched" chip — nothing on a list of what you've watched
  // can match it. A preset carrying it would otherwise put a filter in force
  // with no chip on screen to show it or turn it off.
  const watchValues = useMemo(
    () => (page === 'history' ? HISTORY_WATCH_OPTIONS : WATCH_STATUSES).map(w => w.value),
    [page])

  const liveFilters = useMemo(() => ({
    tags: selectedTags,
    watch: pageWatch,
    summarised: summarisedOnly,
    shorts: contentMode === 'shorts',
    hidden: showHidden,
    length: modeLengths,
  }), [selectedTags, pageWatch, summarisedOnly, contentMode, showHidden, modeLengths])

  const currentFilters = useMemo(
    () => captureFilters(liveFilters, sidebarFilters),
    [liveFilters, sidebarFilters])

  const activePresetId = useMemo(() => {
    // Only ever one: presets are compared by what they select, and two that
    // select the same thing are the same filter under two names.
    const hit = presets.find((p) => {
      const wearable = forPage(p.filters, watchValues)
      return hasAnyFilter(wearable) && isActive(wearable, liveFilters, sidebarFilters)
    })
    return hit?.id ?? null
  }, [presets, liveFilters, sidebarFilters, watchValues])

  // Takes a preset off: every section it set goes back to this page's
  // default. Sections it has nothing to say about (a null watch or length) are
  // left as they are, as when applying.
  const takeOffPreset = useCallback((p: Preset) => {
    const wearable = forPage(p.filters, watchValues)
    if (sidebarFilters.tags) setSelectedTags([])
    if (sidebarFilters.watchStatus && wearable.watch) setPageWatch(defaultsFor(page).watch)
    if (sidebarFilters.summarised) setSummarisedOnly(false)
    if (sidebarFilters.contentMode && p.filters.shorts) setContentMode('videos')
    if (sidebarFilters.hidden) setShowHidden(false)
    if (sidebarFilters.length && p.filters.length) setLengths([])
  }, [sidebarFilters, setPageWatch, watchValues, page])

  // A preset belongs to the page it was put on. The filters it sets are shared
  // across pages, so without this one applied on the feed would still be in
  // force on Watch Later. `setPage` is declared above all this, hence the ref.
  const leavePresetRef = useRef<() => void>(() => {})
  leavePresetRef.current = () => {
    const on = presets.find(p => p.id === activePresetId)
    if (on) takeOffPreset(on)
  }

  const applyPreset = useCallback((p: Preset) => {
    // A second click on the preset that's on takes it off.
    if (p.id === activePresetId) { takeOffPreset(p); return }
    const wearable = forPage(p.filters, watchValues)
    if (sidebarFilters.tags) setSelectedTags(p.filters.tags)
    // A null watch list is "this preset says nothing about the statuses",
    // which is not the same as clearing them — see lib/presets.ts.
    if (sidebarFilters.watchStatus && wearable.watch) setPageWatch(wearable.watch)
    if (sidebarFilters.summarised) setSummarisedOnly(p.filters.summarised)
    if (sidebarFilters.contentMode) setContentMode(p.filters.shorts ? 'shorts' : 'videos')
    if (sidebarFilters.hidden) setShowHidden(p.filters.hidden)
    // Null again means "this preset was saved somewhere with no length chips",
    // so it has nothing to say about them — see lib/presets.ts.
    if (sidebarFilters.length && p.filters.length) setLengths(p.filters.length)
  }, [sidebarFilters, setPageWatch, watchValues, activePresetId, takeOffPreset])

  const storePreset = useCallback(async (name: string) => {
    const saved = await savePreset(name, currentFilters)
    if (!saved) return
    // Saving under an existing name overwrites it server-side, so replace in
    // place rather than appending a second chip with the same label.
    setPresets(prev => prev.some(p => p.id === saved.id)
      ? prev.map(p => (p.id === saved.id ? saved : p))
      : [...prev, saved])
  }, [currentFilters])

  const dropPreset = useCallback(async (id: number) => {
    if (await deletePreset(id)) setPresets(prev => prev.filter(p => p.id !== id))
  }, [])

  // Presets only on the pages with the full filter set — tags, watch status,
  // length and summaries: the feed, Watch Later and History. Elsewhere a
  // preset could only be half-worn, its tags silently dropped. Judged without
  // the Shorts mode, so switching to Shorts doesn't make the section vanish.
  const offersPresets = useMemo(() => {
    const f = pageFilters(page)
    return f.tags && f.watchStatus && f.length && f.summarised
  }, [page])

  // YouTube API token expired/revoked — stats stop updating until re-auth.
  // Rendered in one of two places, by layout (see where it's placed).
  const tokenBanner = tokenBad && !tokenNoticeDismissed && (
    <div className="flex-shrink-0 flex items-center gap-3 px-4 py-2 text-sm bg-amber-500/15 text-amber-300 border-b border-amber-500/30">
      <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86l-8.48 14.7A2 2 0 003.53 21h16.94a2 2 0 001.72-2.44l-8.48-14.7a2 2 0 00-3.42 0z"/>
      </svg>
      <span className="flex-1 min-w-0">
        {t('YouTube API token is expired/revoked — video stats will stop updating.')}{' '}
        <a
          href="/api/auth/login"
          target="_blank"
          rel="noreferrer"
          className="underline font-semibold text-amber-200 hover:text-amber-100"
        >
          {t('Re-authenticate')}
        </a>{' '}{t('to resume.')}
      </span>
      <button
        className="flex-shrink-0 text-amber-300/70 hover:text-amber-200 text-xs px-2 py-0.5"
        onClick={() => { sessionStorage.setItem('yt_token_notice_dismissed', '1'); setTokenNoticeDismissed(true) }}
      >
        Dismiss
      </button>
    </div>
  )

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* Mobile backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-scrim/50 md:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar — full height (contains the logo); overlay on mobile. */}
      <div className={`${mobileMenuOpen ? 'fixed inset-y-0 left-0 z-40' : 'hidden'} md:flex md:relative md:z-auto`}>
        <Sidebar
          tags={tags}
          selectedTags={selectedTags}
          onToggleTag={toggleTag}
          onExcludeTag={excludeTag}
          onSetTags={setSelectedTags}
          page={page}
          // Going somewhere closes the drawer, including to the feed you were
          // already on — setPage keeps that one open (a filter click shouldn't
          // dismiss the panel you're filtering from), but a nav button is the
          // one thing in here that means "I'm done with this panel".
          onPageChange={(p) => { setPage(p); setMobileMenuOpen(false) }}
          onHome={goHome}
          onToggleCollapse={() => {
            if (matchMedia('(max-width: 767px)').matches) {
              setMobileMenuOpen(prev => !prev)
            } else {
              setSidebarCollapsed(prev => !prev)
            }
          }}
          downloadsCount={downloads.length}
          importedCount={imported.length}
          localFoldersCount={localFolders.length}
          playlistsCount={playlists.length}
          onClearFilter={clearFilter}
          presets={presets}
          activePresetId={activePresetId}
          onApplyPreset={offersPresets ? applyPreset : undefined}
          onDeletePreset={dropPreset}
          onSavePreset={offersPresets && hasAnyFilter(currentFilters) ? storePreset : null}
          collapsed={sidebarCollapsed}
          watchLaterCount={watchLater.length}
          likedCount={likedVideos.length}
          summariesCount={summaryFeed.length}
          tagFilteredCounts={tagFilteredCounts}
          hiddenCount={hiddenChannels.size}
          showHidden={showHidden}
          summarisedOnly={summarisedOnly}
          onToggleSummarised={() => setSummarisedOnly(v => !v)}
          onToggleShowHidden={() => setShowHidden(v => !v)}
          watchStatuses={pageWatch}
          onToggleWatchStatus={page === 'history' ? toggleHistoryWatchStatus
            : page === 'channel' ? toggleChannelWatchStatus
            : page === 'playlist' ? togglePlaylistWatchStatus
            : page === 'liked' ? toggleLikedWatchStatus
            : page === 'summaries' ? toggleSummariesWatchStatus : toggleWatchStatus}
          watchStatusOptions={page === 'history' ? HISTORY_WATCH_OPTIONS : WATCH_STATUSES}
          filters={sidebarFilters}
          lengths={modeLengths}
          onToggleLength={toggleLength}
          channelMode={page === 'channel'}
          channelTopics={!browsing}
          channelLabels={channelLabelVocab}
          channelLabelsBuilding={channelLabelsBuilding}
          channelHasTopics={channelHasTopics}
          selectedLabel={selectedLabel}
          onToggleLabel={(l) => setSelectedLabel((cur) => (cur === l ? null : l))}
        />
      </div>

      {/* Right column: token banner + topbar + main content */}
      <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
        {/* Above the page on a desktop. On a phone it rides in the fixed top
            bar instead (below): out here it would sit under that bar, unseen,
            and push the page down by its own height. */}
        {!isMobile && tokenBanner}
      <main ref={mainRef} className="flex-1 overflow-y-auto min-w-0 pb-[env(safe-area-inset-bottom)] md:pb-0 [overflow-anchor:none] [scrollbar-gutter:stable]" style={isMobile ? { paddingTop: topbarHeight } : undefined}>
        {/* TopBar lives INSIDE the scroll container so scrolling works natively
            even when the cursor rests on it. Desktop: sticky at the top. Mobile:
            fixed (out of flow) and slides up/down on scroll — main's paddingTop
            reserves the space. */}
        <div
          ref={topbarRef}
          className={`fixed top-0 inset-x-0 z-20 transition-transform duration-200 md:sticky md:top-0 md:translate-y-0 ${topbarPinned ? 'translate-y-0' : '-translate-y-full'}`}
        >
        {/* On the header's own ground: the banner's tint is see-through, and
            here the page scrolls underneath it. */}
        {isMobile && tokenBanner && <div className="bg-shade-0f">{tokenBanner}</div>}
        {/* The bar shows the CURRENT page's window and sort, straight off its
            view. Passing no window is what hides the slider, so the one table
            that keeps `age` out of the URL keeps it out of the bar too. */}
        <TopBar
          variant={browsing ? 'search' : topBarVariant(page)}
          onImport={page === 'imported' ? () => setImportOpen(true) : undefined}
          contentMode={contentMode}
          onContentModeChange={sidebarFilters.contentMode ? setContentMode : undefined}
          searchQuery={searchInput}
          onSearchChange={onSearchChange}
          onSearchFocus={onSearchFocus}
          searchMode={searchMode}
          onSearchModeChange={onSearchModeChange}
          onSearchSubmit={onSearchSubmit}
          searching={searchingChannel || searchingChannels}
          scoped={searchScoped}
          scopeLabel={t((scopablePage && SEARCHABLE_PAGES[scopablePage]) || 'In this channel')}
          onScopeToggle={
            // Offered wherever a channel is the thing you're looking at: its own
            // page, and the search you opened from it (selectedChannelId outlives
            // that navigation, so the button follows you into the results).
            // A library page gets the same button, on itself and on a search
            // begun there. Hidden when searching YouTube globally.
            searchMode === 'youtube'
              ? undefined
              : scopablePage
                ? (searchPage ? clearPageScope : () => scopeSearchToPage(scopablePage))
                : selectedChannelId && (page === 'channel' || page === 'search')
                  ? (searchChannel ? clearSearchScope : scopeSearchToChannel)
                  : undefined
          }
          age={USES_WINDOW.has(page) && !browsing ? view.age : undefined}
          onAgeChange={setAge}
          count={page === 'feed' ? feedTotal : undefined}
          sort={view.sort}
          onSortChange={setSort}
          onToggleCollapse={() => {
            if (matchMedia('(max-width: 767px)').matches) {
              setMobileMenuOpen(prev => !prev)
            } else {
              setSidebarCollapsed(prev => !prev)
            }
          }}
        />
        </div>

        {selectedTags.length > 0 && sidebarFilters.tags && (
          <div className="sticky z-10 px-4 py-2 border-b border-shade-27 bg-shade-0d flex items-center gap-2" style={{ top: isMobile ? 0 : topbarHeight }}>
            <span className="text-xs text-shade-99 font-medium">Filters:</span>
            <div className="flex flex-wrap gap-1.5">
              {selectedTags.map((tag) => {
                const name = tagName(tag)
                const not = isExcluded(tag)
                const info = tags.find(t => t.name === name)
                return (
                  <button
                    key={tag}
                    // The × means "drop this", not "cycle it on" — a pill you
                    // clicked to be rid of turning into its own opposite is the
                    // one thing this row must not do.
                    onClick={() => clearTag(tag)}
                    title={not ? t('Stop excluding {name}', { name }) : t('Remove the {name} filter', { name })}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-full font-medium hover:opacity-80 transition-opacity ${
                      not ? 'bg-tint-5c2626 text-tint-ffc9c9' : 'bg-white text-black'
                    }`}
                  >
                    <span>{info?.icon || '🏷️'}</span>
                    <span className={not ? 'line-through decoration-2' : ''}>{name}</span>
                    <span className={`ml-0.5 font-bold ${not ? 'text-white/60' : 'text-black/60'}`}>×</span>
                  </button>
                )
              })}
            </div>
            <button
              onClick={clearFilter}
              className="ml-1 text-xs text-shade-99 hover:text-white transition-colors"
            >
              {t('Clear')}
            </button>
          </div>
        )}
        {page === 'settings' ? (
          <SettingsPage onPageDefaultsChange={applyPageDefaults} />
        ) : page === 'admin' ? (
          <AdminPage />
        ) : page === 'search' ? (
          <SearchPage
            query={searchInput}
            mode={searchMode}
            onModeChange={onSearchModeChange}
            submitSeq={searchSubmitSeq}
            onChannelClick={selectChannel}
            onChannelAdded={fetchTags}
            sort={view.sort}
            watchLaterIds={watchLaterIds}
            onToggleWatchLater={toggleWatchLater}
            onDownload={startDownload}
            downloadIds={downloadIds}
            onHideChannel={hideChannel}
            progressById={progressById}
          />
        ) : page === 'playlists' ? (
          <PlaylistsPage playlists={playlists} onOpen={selectPlaylist} onDelete={deletePlaylist} progressById={progressById} />
        ) : page === 'playlist' && selectedPlaylistId != null ? (
          <PlaylistPage
            playlistId={selectedPlaylistId}
            onChannelClick={selectChannel}
            watchLaterIds={watchLaterIds}
            onToggleWatchLater={toggleWatchLater}
            onDownload={startDownload}
            downloadIds={downloadIds}
            onHideChannel={hideChannel}
            progressById={progressById}
            onDeleted={() => setPage('playlists')}
            age={view.age}
            sort={view.sort}
            watchStatuses={playlistWatchStatuses}
            summarisedOnly={summarisedOnly}
            summarisedIds={summarisedIds}
            lengths={lengths}
            q={searchPage === 'playlist' ? searchInput : ''}
          />
        ) : page === 'history' ? (
          <HistoryPage
            history={visibleHistory}
            totalCount={watchHistory.length}
            query={searchPage === 'history' ? searchInput : ''}
            sort={view.sort}
            progressById={progressById}
            onChannelClick={selectChannel}
            watchLaterIds={watchLaterIds}
            onToggleWatchLater={toggleWatchLater}
            onDownload={startDownload}
            downloadIds={downloadIds}
            onRemoveHistory={removeHistory}
          />
        ) : page === 'youtubehome' ? (
          <YouTubeHomePage
            videos={visibleYouTubeHome}
            totalCount={youtubeHome.length}
            syncedAt={youtubeHomeSyncedAt}
            syncing={youtubeHomeSyncing}
            waitingForExtension={youtubeHomeWaiting}
            error={youtubeHomeError}
            onRefresh={refreshYouTubeHome}
            query={searchPage === 'youtubehome' ? searchInput : ''}
            sort={view.sort}
            onChannelClick={selectChannel}
            watchLaterIds={watchLaterIds}
            onToggleWatchLater={toggleWatchLater}
            onDownload={startDownload}
            downloadIds={downloadIds}
            progressById={progressById}
          />
        ) : page === 'imported' ? (
          <ImportedPage
            videos={visibleImported}
            totalCount={imported.length}
            query={searchPage === 'imported' ? searchInput : ''}
            sort={view.sort}
            onChannelClick={selectChannel}
            watchLaterIds={watchLaterIds}
            onToggleWatchLater={toggleWatchLater}
            onDownload={startDownload}
            downloadIds={downloadIds}
            progressById={progressById}
            onRemoveImported={removeImported}
            onImport={() => setImportOpen(true)}
          />
        ) : page === 'local' ? (
          <LocalPage
            folders={localFolders}
            onOpen={selectLocalFolder}
            onAdd={addLocalFolderPath}
            onRemove={removeLocalFolder}
          />
        ) : page === 'localfolder' ? (
          <LocalFolderPage
            folder={localFolderMeta}
            videos={localVideos}
            scanning={localScanning}
            loading={localLoading}
            onBack={() => setPage('local')}
            onRescan={() => { if (localFolderId !== null) loadLocalVideos(localFolderId) }}
            onOpen={openLocalVideo}
          />
        ) : page === 'downloads' ? (
          <DownloadsPage
            downloads={visibleDownloads}
            totalCount={downloads.length}
            query={searchPage === 'downloads' ? searchInput : ''}
            onDelete={deleteDownload}
            onRetry={startDownload}
          />
        ) : page === 'watchlater' ? (
          <div className="px-6 py-4">
            {watchLater.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-64 gap-3 text-shade-aa">
                <svg className="w-12 h-12 text-shade-99" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z"/>
                </svg>
                <p className="text-sm">{t('No videos saved yet.')}</p>
                <p className="text-xs text-shade-99">{t('Hover a video and click the bookmark icon to save it.')}</p>
              </div>
            ) : (() => {
              // Windowed by when you saved it, not when it was published.
              let result = filterByTime(watchLater, view.age, v => v.created_at)
              result = filterByTags(result, selectedTags, tags, tagChannels)
              result = filterByWatchStatus(result, watchStatuses, progressById)
              result = filterBySummarised(result, summarisedOnly, summarisedIds)
              result = filterByLength(result, lengths)
              const wlQuery = searchPage === 'watchlater' ? searchInput.trim() : ''
              result = filterByText(result, wlQuery)
              result = sortVideos(result, view.sort)
              return result.length === 0 ? (
                <div className="flex items-center justify-center h-32 text-shade-99 text-sm">
                  {wlQuery
                    ? t('Nothing saved matches “{q}” with the current filters.', { q: wlQuery })
                    : t('No saved videos match the current filters.')}
                </div>
              ) : (
                <VideoRow
                  group={{ name: t('Watch Later'), icon: '', sort_order: 0, videos: result }}
                  progressById={progressById}
                  onChannelClick={selectChannel}
                  sort={view.sort}
                  watchLaterIds={watchLaterIds}
                  onToggleWatchLater={toggleWatchLater}
                  onDownload={startDownload}
                  downloadIds={downloadIds}
                />
              )
            })()}
          </div>
        ) : page === 'summaries' ? (() => {
          let result = filterByTime(summaryFeed, view.age, v => v.updated_at)
          result = filterByTags(result, selectedTags, tags, tagChannels)
          result = filterByWatchStatus(result, summariesWatchStatuses, progressById)
          result = filterByLength(result, lengths)
          result = sortVideos(result, view.sort)
          return (
            <SummariesPage
              items={result}
              totalCount={summaryFeed.length}
              loading={summaryFeedLoading}
              query={searchPage === 'summaries' ? searchInput.trim() : ''}
              sort={view.sort}
              topbarHeight={topbarHeight}
              focusVideo={focusSummary}
              onRefresh={() => { void fetchSummaryFeed() }}
              onOpenVideo={openWatch}
              onChannelClick={selectChannel}
              watchLaterIds={watchLaterIds}
              onToggleWatchLater={toggleWatchLater}
              onDownload={startDownload}
              downloadIds={downloadIds}
              progressById={progressById}
            />
          )
        })() : page === 'liked' ? (() => {
          let result = filterByTime(likedVideos, view.age, v => v.created_at)
          result = filterByTags(result, selectedTags, tags, tagChannels)
          result = filterByWatchStatus(result, likedWatchStatuses, progressById)
          result = filterBySummarised(result, summarisedOnly, summarisedIds)
          result = filterByLength(result, lengths)
          const likedQuery = searchPage === 'liked' ? searchInput.trim() : ''
          result = filterByText(result, likedQuery)
          return (
            <LikedPage
              videos={result}
              totalCount={likedVideos.length}
              syncedAt={likedSyncedAt}
              syncing={likedSyncing}
              waitingForExtension={likedWaiting}
              error={likedError}
              onSync={syncLikedVideos}
              query={likedQuery}
              sort={view.sort}
              onChannelClick={selectChannel}
              watchLaterIds={watchLaterIds}
              onToggleWatchLater={toggleWatchLater}
              onDownload={startDownload}
              downloadIds={downloadIds}
              progressById={progressById}
            />
          )
        })() : page === 'channel' && selectedChannelId ? (
          <ChannelPage
            channelId={selectedChannelId}
            age={view.age}
            sort={view.sort}
            onSortChange={setSort}
            watchLaterIds={watchLaterIds}
            onToggleWatchLater={toggleWatchLater}
            onDownload={startDownload}
            downloadIds={downloadIds}
            onHideChannel={hideChannel}
            shorts={contentMode === 'shorts'}
            labelFilter={selectedLabel}
            q={searchChannel === selectedChannelId ? scopedQuery : ''}
            onVocabChange={setChannelLabelVocab}
            onBuildingChange={setChannelLabelsBuilding}
            onHasTopicsChange={setChannelHasTopics}
            onHeldChange={setChannelHeld}
            browse={channelBrowse}
            onBrowseChange={changeChannelBrowse}
            onChannelClick={selectChannel}
            progressById={progressById}
            watchStatuses={channelWatchStatuses}
            summarisedOnly={summarisedOnly}
            lengths={modeLengths}
          />
        ) : page === 'feed' ? (
          <div className="px-6 py-4">
            {!feed ? (
              loading ? (
                <div className="flex items-center justify-center h-64 text-shade-aa">
                  {t('Loading feed...')}
                </div>
              ) : (
                <div className="flex items-center justify-center h-64 text-shade-aa">
                  {t('No data yet.')}
                </div>
              )
            ) : (() => {
              const raw = feed.groups[0]
              const loaded = raw?.videos.length ?? 0
              const hasMore = loaded < feedTotal
              // Drop hidden channels' videos from the home feed (unless "show hidden").
              const videos = (hiddenChannels.size === 0 || showHidden)
                ? raw?.videos ?? []
                : (raw?.videos ?? []).filter((v) => !hiddenChannels.has(v.channel_id))
              // Only show an empty-state once there are no more pages to load.
              if (videos.length === 0 && !hasMore) {
                return (
                  <div className="flex items-center justify-center h-64 text-shade-aa">
                    {watchStatuses.length > 0 && watchStatuses.length < WATCH_STATUSES.length
                      ? t('No videos match the watch status filter.')
                      : hiddenChannels.size > 0 && !showHidden
                        ? t('All channels here are hidden from home.')
                        : t('No videos found.')}
                  </div>
                )
              }
              return (
                <VideoRow
                  key="feed"
                  progressById={progressById}
                  group={{ name: t('Feed'), icon: '', sort_order: 0, videos }}
                  onChannelClick={selectChannel}
                  sort={view.sort}
                  watchLaterIds={watchLaterIds}
                  onToggleWatchLater={toggleWatchLater}
                  onDownload={startDownload}
                  downloadIds={downloadIds}
                  onHideChannel={hideChannel}
                  totalCount={feedTotal}
                  onLoadMore={loadMoreFeed}
                  hasMore={hasMore}
                />
              )
            })()}
          </div>
        ) : (
          <ChannelsPage selectedTags={selectedTags} onSelectChannel={selectChannel} sort={view.sort} onSortChange={setSort} hiddenChannels={hiddenChannels} onToggleHidden={toggleHiddenChannel} query={searchPage === 'channels' ? scopedQuery : ''} />
        )}
      </main>
      </div>

      {/* Watch overlay — full-screen, above everything (the sidebar is z-40).
          Rendered outside the page switch so the page underneath stays mounted
          with its scroll and loaded data intact; closing returns you there. */}
      {selectedVideoId && (
        <div className="fixed inset-0 z-[60] bg-shade-0f overflow-y-auto">
          <WatchPage
            key={selectedVideoId}
            videoId={selectedVideoId}
            video={selectedVideo}
            nextFilter={watchNextFilter}
            startAt={startAt}
            initialPanel={watchPanel}
            onChannelClick={selectChannelFromWatch}
            onDownload={startDownload}
            isDownloaded={downloadIds.has(selectedVideoId)}
            hasLocalFile={readyDownloadIds.has(selectedVideoId)}
            downloadsKnown={downloadsKnown}
            rating={ratingsById.get(selectedVideoId) ?? 'none'}
            onRate={rateVideo}
          />
        </div>
      )}
      {/* Local-video overlay — same layering and close-by-back behaviour as the
          watch overlay above; the folder grid stays mounted behind it. */}
      {selectedLocalVideo && (
        <div className="fixed inset-0 z-[60] bg-shade-0f">
          <LocalWatchPage
            key={selectedLocalVideo.id}
            video={selectedLocalVideo}
            folder={localFolderMeta}
            siblings={localVideos}
            onClose={() => history.back()}
            onSelect={openLocalVideo}
            onProgress={() => { if (localFolderId !== null) loadLocalVideos(localFolderId, false) }}
          />
        </div>
      )}
      {importOpen && (
        <ImportDialog onClose={() => setImportOpen(false)} onImport={importVideos} />
      )}
      <Toaster />
    </div>
  )
}