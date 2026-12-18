import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import TopBar from '../components/TopBar'

afterEach(() => { vi.restoreAllMocks() })

const defaultProps = {
  variant: 'feed' as const,
  age: { lo: 0, hi: 2 },
  onAgeChange: vi.fn(),
  sort: 'likes',
  onSortChange: vi.fn(),
  onToggleCollapse: vi.fn(),
}

describe('TopBar', () => {
  it('renders time/sort controls for feed variant', () => {
    render(<TopBar {...defaultProps} />)
    expect(screen.getByText('Past 3d')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Likes' })[0]).toBeInTheDocument()
  })

  it('renders channels sort for channels variant', () => {
    render(<TopBar {...defaultProps} variant="channels" sort="subs" age={undefined} />)
    expect(screen.getAllByRole('button', { name: 'Subs' })[0]).toBeInTheDocument()
    expect(screen.queryByTestId('time-thumb-lo')).not.toBeInTheDocument()
  })

  // The four library pages each open on all time and on their own order, so
  // their bar has to carry both halves — the slider and a leading sort named
  // for what that list's order means.
  it.each([
    ['watchlater', 'Saved'],
    ['imported', 'Added'],
    ['downloads', 'Added'],
    ['history', 'Watched'],
  ] as const)('gives %s a window and a "%s" sort', (variant, label) => {
    render(<TopBar {...defaultProps} variant={variant} sort="recent" age={{ lo: 0, hi: 9 }} />)
    expect(screen.getByText('All time')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: label })[0]).toBeInTheDocument()
  })

  // Nothing to order and nothing to window: no second row at all.
  it.each(['search', 'playlists', 'local', 'settings'] as const)('shows no controls on %s', (variant) => {
    render(<TopBar {...defaultProps} variant={variant} />)
    expect(screen.queryByTestId('time-thumb-lo')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Likes' })).not.toBeInTheDocument()
  })

  it('renders collapse toggle button', () => {
    render(<TopBar {...defaultProps} />)
    expect(screen.getByRole('button', { name: 'Toggle sidebar' })).toBeInTheDocument()
  })

  it('calls onToggleCollapse when collapse button is clicked', () => {
    const onToggleCollapse = vi.fn()
    render(<TopBar {...defaultProps} onToggleCollapse={onToggleCollapse} />)
    fireEvent.click(screen.getByRole('button', { name: 'Toggle sidebar' }))
    expect(onToggleCollapse).toHaveBeenCalled()
  })

  it('renders a search box', () => {
    render(<TopBar {...defaultProps} />)
    expect(screen.getByRole('combobox', { name: 'Search' })).toBeInTheDocument()
  })

  it('renders channel variant controls in topbar', () => {
    render(<TopBar {...defaultProps} variant="channel" age={{ lo: 0, hi: 5 }} />)
    expect(screen.getByText('Past 1m')).toBeInTheDocument()
  })
})

// Confining a search to one channel. One button, lit or not — its words never
// change, because what it does never changes.
describe('TopBar — search scope', () => {
  it('offers nowhere to narrow to by default', () => {
    render(<TopBar {...defaultProps} />)
    expect(screen.queryByRole('button', { name: 'Search only this channel' })).not.toBeInTheDocument()
  })

  it('offers the narrowing when a channel is on screen', () => {
    const onScopeToggle = vi.fn()
    render(<TopBar {...defaultProps} variant="channel" onScopeToggle={onScopeToggle} />)
    const btn = screen.getByRole('button', { name: 'Search only this channel' })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(btn)
    expect(onScopeToggle).toHaveBeenCalled()
  })

  // Lit, not relabelled: the name of the channel is on the page already, and a
  // button whose words change is a different button.
  it('shows the same words when it is on, marked pressed', () => {
    render(<TopBar {...defaultProps} scoped onScopeToggle={vi.fn()} />)
    const btn = screen.getByRole('button', { name: 'Search only this channel' })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    expect(btn).toHaveTextContent('In this channel')
  })

  // Widening the search is not abandoning it: the same button turns the scope
  // off and the typed query stays put.
  it('widens without clearing the query', () => {
    const onScopeToggle = vi.fn()
    const onSearchChange = vi.fn()
    render(
      <TopBar {...defaultProps} searchQuery="pasta" scoped
        onScopeToggle={onScopeToggle} onSearchChange={onSearchChange} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search only this channel' }))
    expect(onScopeToggle).toHaveBeenCalled()
    expect(onSearchChange).not.toHaveBeenCalled()
  })
})

describe('TopBar — YouTube search mode & live suggestions', () => {
  it('switches between My Feed and YouTube search modes', () => {
    const onSearchModeChange = vi.fn()
    render(<TopBar {...defaultProps} searchMode="feed" onSearchModeChange={onSearchModeChange} />)
    const feedBtn = screen.getByRole('button', { name: 'My Feed' })
    const ytBtn = screen.getByRole('button', { name: 'Search YouTube' })
    expect(feedBtn).toHaveAttribute('aria-pressed', 'true')
    expect(ytBtn).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(ytBtn)
    expect(onSearchModeChange).toHaveBeenCalledWith('youtube')
  })

  it('hides local scope buttons (such as In YouTube Home) when in YouTube search mode', () => {
    const { rerender } = render(
      <TopBar
        {...defaultProps}
        searchMode="feed"
        onSearchModeChange={vi.fn()}
        scopeLabel="In YouTube Home"
        onScopeToggle={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: 'Search only YouTube Home' })).toBeInTheDocument()

    rerender(
      <TopBar
        {...defaultProps}
        searchMode="youtube"
        onSearchModeChange={vi.fn()}
        scopeLabel="In YouTube Home"
        onScopeToggle={vi.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Search only YouTube Home' })).not.toBeInTheDocument()
  })

  it('shows live YouTube keyword suggestions and supports keyboard selection', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ query: 'lofi', suggestions: ['lofi girl', 'lofi beats'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onSearchChange = vi.fn()
    const onSearchSubmit = vi.fn()
    render(
      <TopBar
        {...defaultProps}
        searchQuery="lofi"
        onSearchChange={onSearchChange}
        onSearchSubmit={onSearchSubmit}
      />,
    )
    const input = screen.getByRole('combobox', { name: 'Search' })
    fireEvent.focus(input)

    const opt1 = await screen.findByRole('option', { name: 'lofi girl' })
    expect(opt1).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'lofi beats' })).toBeInTheDocument()

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(opt1).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSearchChange).toHaveBeenCalledWith('lofi girl')
    expect(onSearchSubmit).toHaveBeenCalledWith('lofi girl')
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    })
  })
})
