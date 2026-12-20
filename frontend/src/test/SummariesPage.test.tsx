import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import SummariesPage, { type SummaryFeedItem } from '../components/SummariesPage'

const ITEMS: SummaryFeedItem[] = [
  {
    youtube_id: 'vid1',
    title: 'Rust vs Go Benchmarks',
    channel_id: 'ch1',
    channel_name: 'Systems Lab',
    channel_thumbnail: '',
    thumbnail_url: 'https://i.ytimg.com/vi/vid1/hqdefault.jpg',
    duration_seconds: 745,
    published_at: '2026-01-01T00:00:00',
    view_count: 10000,
    like_count: 500,
    score: 1,
    updated_at: '2026-01-02T12:00:00',
    summaries: [
      {
        kind: 'short',
        content: 'Compares memory usage and latency at [02:15].',
        created_at: '2026-01-02T11:00:00',
      },
      {
        kind: 'comments',
        content: 'Viewers praised the fair methodology.',
        created_at: '2026-01-02T12:00:00',
      },
    ],
  },
  {
    youtube_id: 'vid2',
    title: 'Making Sourdough at Home',
    channel_id: 'ch2',
    channel_name: 'Bake Daily',
    channel_thumbnail: '',
    thumbnail_url: 'https://i.ytimg.com/vi/vid2/hqdefault.jpg',
    duration_seconds: 420,
    published_at: '2026-01-01T00:00:00',
    view_count: 4200,
    like_count: 200,
    score: 1,
    updated_at: '2026-01-02T10:00:00',
    summaries: [
      {
        kind: 'long',
        content: '## Starter\nFeed the levain overnight and bake at 250C.',
        created_at: '2026-01-02T10:00:00',
      },
    ],
  },
]

describe('SummariesPage', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders an empty state when there are no summaries', () => {
    render(
      <SummariesPage
        items={[]}
        loading={false}
        onRefresh={vi.fn()}
        onOpenVideo={vi.fn()}
        onChannelClick={vi.fn()}
      />,
    )
    expect(screen.getByText('No summaries yet.')).toBeInTheDocument()
  })

  it('renders summaries and switches tabs on a video with multiple summary kinds', () => {
    render(
      <SummariesPage
        items={ITEMS}
        loading={false}
        onRefresh={vi.fn()}
        onOpenVideo={vi.fn()}
        onChannelClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Rust vs Go Benchmarks')).toBeInTheDocument()
    expect(screen.getByText(/Compares memory usage and latency/)).toBeInTheDocument()

    const commentsTab = screen.getByRole('tab', { name: /Summarise comments/i })
    fireEvent.click(commentsTab)
    expect(screen.getByText('Viewers praised the fair methodology.')).toBeInTheDocument()
  })

  it('filters by summary kind pill and focuses that kind on matching cards', () => {
    render(
      <SummariesPage
        items={ITEMS}
        loading={false}
        onRefresh={vi.fn()}
        onOpenVideo={vi.fn()}
        onChannelClick={vi.fn()}
      />,
    )

    // Filter to Long summary -> only vid2 remains
    fireEvent.click(screen.getByRole('button', { name: /Long summary/i }))
    expect(screen.queryByText('Rust vs Go Benchmarks')).not.toBeInTheDocument()
    expect(screen.getByText('Making Sourdough at Home')).toBeInTheDocument()

    // Filter to Summarise comments -> only vid1 remains and switches straight to comments summary
    fireEvent.click(screen.getByRole('button', { name: /Summarise comments/i }))
    expect(screen.getByText('Rust vs Go Benchmarks')).toBeInTheDocument()
    expect(screen.getByText('Viewers praised the fair methodology.')).toBeInTheDocument()
  })

  it('filters by search query across summary body text', () => {
    render(
      <SummariesPage
        items={ITEMS}
        loading={false}
        query="levain"
        onRefresh={vi.fn()}
        onOpenVideo={vi.fn()}
        onChannelClick={vi.fn()}
      />,
    )
    expect(screen.queryByText('Rust vs Go Benchmarks')).not.toBeInTheDocument()
    expect(screen.getByText('Making Sourdough at Home')).toBeInTheDocument()
  })

  it('opens video at clicked timestamp, navigates to channel, and opens Ask AI drawer in place', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({
        thread_id: '',
        threads: [{ id: '', title: 'Short summary', count: 2 }],
        messages: [
          { role: 'user', content: 'Summarise this video in about three sentences.' },
          { role: 'assistant', content: 'In-drawer answer mentioning [03:00].' },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    const onOpenVideo = vi.fn()
    const onChannelClick = vi.fn()
    const onRefresh = vi.fn()
    render(
      <SummariesPage
        items={ITEMS}
        loading={false}
        onRefresh={onRefresh}
        onOpenVideo={onOpenVideo}
        onChannelClick={onChannelClick}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '02:15' }))
    expect(onOpenVideo).toHaveBeenCalledWith(ITEMS[0], { startAt: 135 })

    fireEvent.click(screen.getByText('Systems Lab'))
    expect(onChannelClick).toHaveBeenCalledWith('ch1')

    onOpenVideo.mockClear()

    // Clicking Ask AI opens the right-side chat panel without navigating to the watch page
    fireEvent.click(screen.getAllByRole('button', { name: /Ask AI/i })[0])
    expect(onOpenVideo).not.toHaveBeenCalled()
    expect(screen.getByRole('complementary', { name: 'Ask AI' })).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText(/In-drawer answer mentioning/)).toBeInTheDocument()
    })

    // Clicking a timestamp inside the chat panel opens the video at that time
    fireEvent.click(screen.getByRole('button', { name: '03:00' }))
    expect(onOpenVideo).toHaveBeenCalledWith(ITEMS[0], { startAt: 180 })

    // Closing the panel dismisses it and refreshes summaries
    fireEvent.click(screen.getByRole('button', { name: 'Close the chat' }))
    expect(screen.queryByRole('complementary', { name: 'Ask AI' })).not.toBeInTheDocument()
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('highlights and focuses the target video when arriving from a summary notification', () => {
    const { container } = render(
      <SummariesPage
        items={ITEMS}
        loading={false}
        focusVideo={{ videoId: 'vid2', seq: 1 }}
        onRefresh={vi.fn()}
        onOpenVideo={vi.fn()}
        onChannelClick={vi.fn()}
      />,
    )
    const card = container.querySelector('[data-summary-video-id="vid2"]')
    expect(card?.className).toMatch(/border-tint-3ea6ff/)
  })

  it('cleans up resize listeners and body styles when unmounted mid-drag', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ thread_id: '', threads: [], messages: [] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }),
    )
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const { container, unmount } = render(
      <SummariesPage
        items={ITEMS}
        loading={false}
        onRefresh={vi.fn()}
        onOpenVideo={vi.fn()}
        onChannelClick={vi.fn()}
      />,
    )

    fireEvent.click(screen.getAllByRole('button', { name: /Ask AI/i })[0])
    const handle = container.querySelector('.cursor-col-resize') as HTMLElement
    expect(handle).toBeTruthy()
    fireEvent.pointerDown(handle, { clientX: 800 })

    expect(document.body.style.cursor).toBe('col-resize')
    expect(document.body.style.userSelect).toBe('none')

    unmount()
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    expect(removeSpy.mock.calls.some(([type]) => type === 'pointermove')).toBe(true)
    expect(removeSpy.mock.calls.some(([type]) => type === 'pointerup')).toBe(true)
  })
})
