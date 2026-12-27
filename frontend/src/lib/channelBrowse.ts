/**
 * What the channel page is showing of a channel you don't follow: which of its
 * lists, in which of YouTube's orders, or one of its playlists opened. It rides
 * in the URL, so back steps out of a playlist and a reload stays in it.
 */
export type BrowseTab = 'videos' | 'shorts' | 'live' | 'playlists'
export type BrowseSort = 'latest' | 'popular' | 'oldest'
export type BrowseView = { tab: BrowseTab; sort: BrowseSort; playlist: string | null }

export const BROWSE_TABS: readonly BrowseTab[] = ['videos', 'shorts', 'live', 'playlists']
export const BROWSE_SORTS: readonly BrowseSort[] = ['latest', 'popular', 'oldest']
export const BROWSE_DEFAULT: BrowseView = { tab: 'videos', sort: 'latest', playlist: null }

export function parseBrowse(p: URLSearchParams): BrowseView {
  const tab = p.get('tab') as BrowseTab
  const sort = p.get('order') as BrowseSort
  const playlist = p.get('list')
  return {
    tab: BROWSE_TABS.includes(tab) ? tab : BROWSE_DEFAULT.tab,
    sort: BROWSE_SORTS.includes(sort) ? sort : BROWSE_DEFAULT.sort,
    playlist: playlist && /^[\w-]{2,64}$/.test(playlist) ? playlist : null,
  }
}

/** Only what differs from the default is written, like every other filter. */
export function writeBrowse(p: URLSearchParams, v: BrowseView) {
  if (v.tab !== BROWSE_DEFAULT.tab) p.set('tab', v.tab)
  if (v.sort !== BROWSE_DEFAULT.sort) p.set('order', v.sort)
  if (v.playlist) p.set('list', v.playlist)
}
