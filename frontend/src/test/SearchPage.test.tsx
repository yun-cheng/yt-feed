import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import SearchPage from '../components/SearchPage'

afterEach(() => { vi.restoreAllMocks() })

describe('SearchPage — My Feed and YouTube tabs', () => {
  it('renders My Feed and YouTube tabs and switches modes', () => {
    const onModeChange = vi.fn()
    render(<SearchPage query="" mode="feed" onModeChange={onModeChange} onChannelClick={vi.fn()} />)
    const feedTab = screen.getByRole('tab', { name: 'My Feed' })
    const ytTab = screen.getByRole('tab', { name: 'YouTube' })
    expect(feedTab).toHaveAttribute('aria-selected', 'true')
    expect(ytTab).toHaveAttribute('aria-selected', 'false')

    fireEvent.click(ytTab)
    expect(onModeChange).toHaveBeenCalledWith('youtube')
  })

  it('offers Search on YouTube when My Feed has no results', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ channels: [], videos: [], videos_total: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onModeChange = vi.fn()
    render(<SearchPage query="obscure" mode="feed" onModeChange={onModeChange} onChannelClick={vi.fn()} />)

    const btn = await screen.findByRole('button', { name: 'Search on YouTube' })
    fireEvent.click(btn)
    expect(onModeChange).toHaveBeenCalledWith('youtube')
  })

  it('loads global YouTube search results and adds an unfollowed channel', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.startsWith('/api/search/youtube')) {
        return new Response(JSON.stringify({
          channels: [
            {
              youtube_id: 'UCBJycsmduvYEL83R_U4JriQ',
              title: 'Marques Brownlee',
              thumbnail_url: 'https://yt3.ggpht.com/avatar.jpg',
              handle: '@mkbhd',
              subscriber_text: '21M subscribers',
              in_feed: false,
            },
          ],
          videos: [
            {
              youtube_id: 'jNQXAC9IVRw',
              title: 'Me at the zoo',
              channel_id: 'UC4QobU6STFB0P71PMvOGN5A',
              channel_name: 'jawed',
              thumbnail_url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
              published_at: '2026-12-16T00:00:00+00:00',
              view_count: 1000,
              like_count: 0,
              duration_seconds: 19,
              score: 0,
            },
          ],
          continuation: null,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/api/channels/add') {
        return new Response(JSON.stringify({ status: 'ok', already: false, scanning: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200 })
    })

    const onChannelAdded = vi.fn()
    render(
      <SearchPage
        query="mkbhd"
        mode="youtube"
        onModeChange={vi.fn()}
        onChannelClick={vi.fn()}
        onChannelAdded={onChannelAdded}
      />,
    )

    expect(await screen.findByText('Marques Brownlee')).toBeInTheDocument()
    expect(screen.getByText('Me at the zoo')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => {
      expect(screen.getByText('In My Feed')).toBeInTheDocument()
    })
    expect(onChannelAdded).toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/channels/add',
      expect.objectContaining({ method: 'POST' }),
    )
  })
})
