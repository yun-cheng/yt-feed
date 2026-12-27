/**
 * The page of a channel you don't follow: YouTube's lists, asked for as they're
 * opened. Pinned: which list each control asks for, that a playlist opens and
 * pages, that the cards leave out what YouTube's lists don't say, and that a
 * list that can't be read still leaves the way to add the channel.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import ChannelPage from '../components/ChannelPage'
import { buildPath } from '../App'
import { BROWSE_DEFAULT, parseBrowse } from '../lib/channelBrowse'
import type { BrowseView } from '../lib/channelBrowse'
import { ALL_RANGE } from '../lib/timeWindow'

const ID = 'UCaaaaaaaaaaaaaaaaaaaaaa'
const INFO = {
  youtube_id: ID, title: 'Somebody', description: '', thumbnail_url: '',
  subscriber_count: 5, topics: [], known: false, source: '',
}
const video = (id: string, title: string, more = {}) => ({
  youtube_id: id, title, channel_id: ID, channel_name: '', channel_thumbnail: '', thumbnail_url: '',
  published_at: new Date(Date.now() - 9 * 86400_000).toISOString(), view_count: 1_800_000, like_count: 0,
  duration_seconds: 60, score: 0, rough: true, ...more,
})
const FIRST = { tabs: ['videos', 'live', 'playlists'], sorts: ['latest', 'popular', 'oldest'], title: '' }

let asked: URLSearchParams[]
let calls: string[]
let answer: (p: URLSearchParams) => unknown

beforeEach(() => {
  asked = []; calls = []
  answer = (p) => {
    if (p.get('playlist')) return { videos: [video('p1', 'In the playlist')], playlists: [], continuation: null, tabs: [], sorts: [], title: 'Best of' }
    if (p.get('tab') === 'playlists') return { ...FIRST, sorts: [], videos: [], continuation: null, playlists: [{ youtube_id: 'PL1', title: 'Best of', thumbnail_url: '', video_count: 11 }] }
    if (p.get('q')) return { ...FIRST, sorts: [], videos: [video('q1', 'A match')], playlists: [], continuation: null }
    return { ...FIRST, videos: [video('v1', `By ${p.get('sort')}`)], playlists: [], continuation: null }
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/videos?')) return reply(404, { detail: 'Channel not found' })
    if (url.includes('/lookup')) return reply(200, INFO)
    if (url.includes('/browse?')) {
      const p = new URLSearchParams(url.split('?')[1])
      asked.push(p)
      const body = answer(p)
      return body ? reply(200, body) : reply(502, { detail: 'no' })
    }
    return reply(200, {})
  }))
})
afterEach(() => { vi.unstubAllGlobals() })

// One function, as App's setters are: a new one each render would start the page over.
const noop = () => {}

function Page({ q = '', sort = 'likes', onHeld = noop, onChannel = noop }: { q?: string; sort?: string; onHeld?: (h: boolean) => void; onChannel?: (id: string) => void }) {
  const [browse, setBrowse] = useState<BrowseView>(BROWSE_DEFAULT)
  return (
    <ChannelPage channelId={ID} age={ALL_RANGE} sort={sort} onSortChange={() => {}} q={q}
      browse={browse} onBrowseChange={setBrowse} onHeldChange={onHeld} onChannelClick={onChannel} />
  )
}
const last = () => Object.fromEntries(asked[asked.length - 1])

describe('a channel you don’t follow', () => {
  it('lists its videos, with only what YouTube’s list says of them', async () => {
    const onHeld = vi.fn()
    render(<Page onHeld={onHeld} />)
    expect(await screen.findByText('By latest')).toBeInTheDocument()
    expect(last()).toEqual({ tab: 'videos', sort: 'latest' })
    expect(screen.getByText('1.8M views')).toBeInTheDocument()
    expect(screen.getByText('9d ago')).toBeInTheDocument()
    expect(screen.queryByText(/likes/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add to your feed' })).toBeInTheDocument()
    expect(onHeld).toHaveBeenLastCalledWith(false)
  })

  it('offers the lists the channel has, and asks for the one you pick', async () => {
    render(<Page />)
    await screen.findByText('By latest')
    expect(screen.getAllByRole('tab').map((e) => e.textContent)).toEqual(['Videos', 'Live', 'Playlists'])
    fireEvent.click(screen.getByRole('button', { name: 'Popular' }))
    expect(await screen.findByText('By popular')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Live' }))
    await waitFor(() => expect(last()).toEqual({ tab: 'live', sort: 'latest' }))
  })

  it('opens a playlist, and goes back to the list of them', async () => {
    render(<Page />)
    await screen.findByText('By latest')
    fireEvent.click(screen.getByRole('tab', { name: 'Playlists' }))
    expect(await screen.findByText('11 videos')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Best of/ }))
    expect(await screen.findByText('In the playlist')).toBeInTheDocument()
    expect(last()).toEqual({ playlist: 'PL1' })
    fireEvent.click(screen.getByRole('button', { name: /Playlists/ }))
    expect(await screen.findByText('11 videos')).toBeInTheDocument()
  })

  it('loads the next page of a list by its token, once per video', async () => {
    const first = answer
    answer = (p) => p.get('continuation')
      ? { videos: [video('v1', 'Twice'), video('v2', 'Next one')], playlists: [], continuation: null }
      : { ...(first(p) as object), continuation: 'tok' }
    let seen: IntersectionObserverCallback = () => {}
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) { seen = cb }
      observe() {} unobserve() {} disconnect() {}
    })
    render(<Page />)
    await screen.findByText('By latest')
    seen([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    expect(await screen.findByText('Next one')).toBeInTheDocument()
    expect(last()).toEqual({ continuation: 'tok' })
    expect(screen.queryByText('Twice')).toBeNull()
  })

  it('searches inside the channel, and asks who it is only once', async () => {
    const { rerender } = render(<Page />)
    await screen.findByText('By latest')
    rerender(<Page q="soup" sort="relevance" />)
    expect(await screen.findByText('A match')).toBeInTheDocument()
    expect(last()).toEqual({ q: 'soup' })
    expect(calls.filter((u) => u.includes('/lookup'))).toHaveLength(1)
    expect(calls.filter((u) => u.includes('/videos?'))).toHaveLength(1)
  })

  it('sends another channel’s name in a playlist to its page here', async () => {
    const onChannel = vi.fn()
    answer = () => ({ ...FIRST, videos: [video('v1', 'Theirs', { channel_id: 'UCother', channel_name: 'Other' })], playlists: [], continuation: null })
    render(<Page onChannel={onChannel} />)
    fireEvent.click(await screen.findByText('Other'))
    expect(onChannel).toHaveBeenCalledWith('UCother')
  })

  it('says so when YouTube can’t be read, and still offers to add it', async () => {
    const works = answer
    answer = () => null
    render(<Page />)
    expect(await screen.findByText(/Couldn’t read this channel/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add to your feed' })).toBeInTheDocument()
    answer = works
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('By latest')).toBeInTheDocument()
  })
})

describe('its place in the URL', () => {
  it('round-trips, and writes nothing for the default', () => {
    expect(buildPath({ page: 'channel', channelId: ID, browse: BROWSE_DEFAULT })).toBe(`/channel/${ID}`)
    const view: BrowseView = { tab: 'playlists', sort: 'latest', playlist: 'PL1' }
    const url = buildPath({ page: 'channel', channelId: ID, browse: view })
    expect(parseBrowse(new URLSearchParams(url.split('?')[1]))).toEqual(view)
    expect(parseBrowse(new URLSearchParams('tab=nope&order=x&list=a%20b'))).toEqual(BROWSE_DEFAULT)
  })
})
