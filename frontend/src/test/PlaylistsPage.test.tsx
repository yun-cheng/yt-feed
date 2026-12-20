import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import PlaylistsPage, { type PlaylistSummary } from '../components/PlaylistsPage'
import { loadTabManagerPlaylists } from '../lib/tabManagerPlaylists'

const LISTS: PlaylistSummary[] = [
  { id: 1, name: 'Tech Deep Dives', item_count: 2, thumbnail_url: 'https://i.ytimg.com/vi/a/mqdefault.jpg' },
  { id: 2, name: 'Cooking Favorites', item_count: 1, thumbnail_url: 'https://i.ytimg.com/vi/b/mqdefault.jpg' },
]

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('PlaylistsPage', () => {
  it('hides delete behind the More actions menu and lets users toggle Tab Manager pinning', () => {
    const onDelete = vi.fn()
    const onOpen = vi.fn()
    render(<PlaylistsPage playlists={LISTS} onOpen={onOpen} onDelete={onDelete} />)

    // Delete is tucked inside the ⋮ menu, not exposed directly on the card
    expect(screen.queryByRole('button', { name: 'Delete playlist' })).toBeNull()

    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0])
    expect(screen.getByRole('menuitem', { name: 'Delete playlist' })).toBeInTheDocument()

    // Pin to Tab Manager
    fireEvent.click(screen.getByRole('menuitem', { name: 'Show in Tab Manager' }))
    expect(loadTabManagerPlaylists()).toEqual([1])
    expect(screen.getByText('Tab Manager')).toBeInTheDocument()
    expect(onOpen).not.toHaveBeenCalled()

    // Delete via menu also unpins from Tab Manager
    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete playlist' }))
    expect(onDelete).toHaveBeenCalledWith(1)
    expect(loadTabManagerPlaylists()).toEqual([])
  })

  it('switches between Grid and Rows view and renders playlist video shelves in Rows view', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/api/playlists/1')) {
        return new Response(JSON.stringify({
          id: 1,
          name: 'Tech Deep Dives',
          videos: [
            { youtube_id: 'vid11111111', title: 'Compilers 101', channel_id: 'c1', channel_name: 'Dev', thumbnail_url: '', duration_seconds: 600, published_at: '', view_count: 0, like_count: 0, score: 0 },
          ],
        }), { status: 200 })
      }
      if (String(url).includes('/api/playlists/2')) {
        return new Response(JSON.stringify({
          id: 2,
          name: 'Cooking Favorites',
          videos: [
            { youtube_id: 'vid22222222', title: 'Ramen Broth', channel_id: 'c2', channel_name: 'Chef', thumbnail_url: '', duration_seconds: 420, published_at: '', view_count: 0, like_count: 0, score: 0 },
          ],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }))

    render(<PlaylistsPage playlists={LISTS} onOpen={vi.fn()} onDelete={vi.fn()} />)
    expect(screen.queryByTestId('playlists-rows-view')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Rows' }))
    expect(screen.getByTestId('playlists-rows-view')).toBeInTheDocument()
    expect(await screen.findByText('Compilers 101')).toBeInTheDocument()
    expect(await screen.findByText('Ramen Broth')).toBeInTheDocument()

    // Switch back to Grid view
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }))
    await waitFor(() => expect(screen.queryByTestId('playlists-rows-view')).toBeNull())
  })

  it('fetches each playlist exactly once in Rows view without cancelling sibling requests', async () => {
    const lists: PlaylistSummary[] = [
      { id: 1, name: 'One', item_count: 1, thumbnail_url: '' },
      { id: 2, name: 'Two', item_count: 1, thumbnail_url: '' },
      { id: 3, name: 'Three', item_count: 1, thumbnail_url: '' },
    ]
    const resolvers = new Map<number, () => void>()
    const calls: number[] = []
    const aborted: number[] = []

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      const m = String(url).match(/\/api\/playlists\/(\d+)/)
      const id = m ? Number(m[1]) : 0
      calls.push(id)
      init?.signal?.addEventListener('abort', () => aborted.push(id))
      return new Promise<Response>((resolve) => {
        resolvers.set(id, () => {
          resolve(new Response(JSON.stringify({
            id,
            name: `List ${id}`,
            videos: [{
              youtube_id: `vid_${id}`, title: `Video ${id}`, channel_id: 'c1', channel_name: 'Ch',
              thumbnail_url: '', duration_seconds: 60, published_at: '', view_count: 0, like_count: 0, score: 0,
            }],
          }), { status: 200 }))
        })
      })
    }))

    render(<PlaylistsPage playlists={lists} onOpen={vi.fn()} onDelete={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rows' }))
    await waitFor(() => expect(calls).toEqual([1, 2, 3]))

    // Resolve sequentially — resolving #1 must NOT abort or refetch #2 and #3
    resolvers.get(1)!()
    expect(await screen.findByText('Video 1')).toBeInTheDocument()
    expect(aborted).toEqual([])
    expect(calls).toEqual([1, 2, 3])

    resolvers.get(2)!()
    expect(await screen.findByText('Video 2')).toBeInTheDocument()
    resolvers.get(3)!()
    expect(await screen.findByText('Video 3')).toBeInTheDocument()

    expect(aborted).toEqual([])
    expect(calls).toEqual([1, 2, 3])
  })

  it('aborts in-flight row fetches when switching to Grid and retries only unfinished rows on return', async () => {
    const resolvers = new Map<number, () => void>()
    const calls: number[] = []
    let aborted2 = false

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      const m = String(url).match(/\/api\/playlists\/(\d+)/)
      const id = m ? Number(m[1]) : 0
      calls.push(id)
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          if (id === 2) aborted2 = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
        resolvers.set(id, () => {
          resolve(new Response(JSON.stringify({
            id,
            name: `List ${id}`,
            videos: [{
              youtube_id: `vid_${id}`, title: `Video ${id}`, channel_id: 'c1', channel_name: 'Ch',
              thumbnail_url: '', duration_seconds: 60, published_at: '', view_count: 0, like_count: 0, score: 0,
            }],
          }), { status: 200 }))
        })
      })
    }))

    render(<PlaylistsPage playlists={LISTS} onOpen={vi.fn()} onDelete={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rows' }))
    await waitFor(() => expect(calls).toEqual([1, 2]))

    // Playlist 1 finishes; playlist 2 is still in flight
    resolvers.get(1)!()
    expect(await screen.findByText('Video 1')).toBeInTheDocument()

    // Switch to Grid — aborts playlist 2
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }))
    expect(aborted2).toBe(true)

    // Switch back to Rows — only playlist 2 is retried (playlist 1 stays cached)
    fireEvent.click(screen.getByRole('button', { name: 'Rows' }))
    await waitFor(() => expect(calls).toEqual([1, 2, 2]))
    resolvers.get(2)!()
    expect(await screen.findByText('Video 2')).toBeInTheDocument()
  })
})
