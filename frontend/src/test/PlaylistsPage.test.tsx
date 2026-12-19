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
})
