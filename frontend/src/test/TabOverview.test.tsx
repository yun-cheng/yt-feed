import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import TabOverview, { dropTarget, shortTitle, tabKeys, watchedVideo, type OverviewWindow, type TabOverviewApi } from '../components/TabOverview'

const VIDEO = {
  youtube_id: 'jNQXAC9IVRw', title: 'Me at the zoo', channel_id: 'UC4QobU6STFB0P71PMvOGN5A', channel_name: 'jawed',
  thumbnail_url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg', published_at: '2005-04-24T03:31:52Z',
  view_count: 1, like_count: 1, duration_seconds: 19, score: 0,
}

const windows: OverviewWindow[] = [
  { id: 1, current: true, tabs: [
    { id: 10, title: 'Settings - My Feed', path: '/settings', icon: '/favicon.svg', shot: 'data:image/jpeg;base64,AAAA', active: false, audible: false, loaded: true },
    { id: 11, title: 'Me at the zoo - My Feed', path: '/watch/jNQXAC9IVRw', icon: '', shot: '', active: true, audible: true, loaded: true },
  ] },
  { id: 2, current: false, tabs: [
    { id: 20, title: 'History - My Feed', path: '/history', icon: '/favicon.svg', shot: '', active: true, audible: false, loaded: false },
  ] },
]

function fakeApi() {
  let changed: () => void = () => {}
  const api: TabOverviewApi & { fire(): void } = {
    list: vi.fn(async () => ({ windows })),
    select: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    hide: vi.fn(async () => {}),
    move: vi.fn(async () => {}),
    onChange: vi.fn((cb) => { changed = cb; return () => {} }),
    fire: () => changed(),
  }
  return api
}

beforeAll(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    new Response(JSON.stringify(String(url).includes('/api/feed/video/jNQXAC9IVRw') ? VIDEO : {}), { status: 200 })))
})
afterEach(() => vi.clearAllMocks())

describe('the tab overview', () => {
  it('shows each window’s tabs, this one first, a video’s tab as its feed card', async () => {
    const api = fakeApi()
    render(<TabOverview api={api} />)
    expect(await screen.findByRole('region', { name: 'This window' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Window 2' })).toBeTruthy()
    expect(await screen.findByRole('heading', { name: 'Me at the zoo' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'History' })).toBeTruthy()
    const cards = screen.getAllByTestId('tab-card')
    expect(cards.map((c) => c.dataset.tabId)).toEqual(['10', '11', '20'])
    expect(cards[1].dataset.active).toBe('true')
  })

  it('goes to a tab on a click, in whichever window; closes one from its button', async () => {
    const api = fakeApi()
    render(<TabOverview api={api} />)
    fireEvent.click(await screen.findByRole('heading', { name: 'History' }))
    expect(api.select).toHaveBeenCalledWith(20)
    // Once its feed card is in (the video looked up), not the stand-in before it.
    const videoCard = () => document.querySelector('[data-tab-id="11"] img[src*="ytimg"]')
    await waitFor(() => expect(videoCard()).toBeTruthy())
    fireEvent.click(videoCard()!)
    expect(api.select).toHaveBeenCalledWith(11)
    fireEvent.click(screen.getAllByRole('button', { name: 'Close tab' })[0])
    expect(api.close).toHaveBeenCalledWith(10)
    expect(api.select).toHaveBeenCalledTimes(2)
  })

  it('goes back on Esc or a click beside the cards, and follows the tabs as they change', async () => {
    const api = fakeApi()
    render(<TabOverview api={api} />)
    await screen.findByRole('heading', { name: 'Settings' })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(screen.getByTestId('tab-overview'))
    expect(api.hide).toHaveBeenCalledTimes(2)
    await act(async () => { api.fire() })
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2))
  })

  it('reads titles and watch pages', () => {
    expect(shortTitle('Me at the zoo - My Feed')).toBe('Me at the zoo')
    expect(shortTitle('My Feed')).toBe('My Feed')
    expect(watchedVideo('/watch/jNQXAC9IVRw')).toBe('jNQXAC9IVRw')
    expect(watchedVideo('/channel/UC4QobU6STFB0P71PMvOGN5A')).toBeNull()
  })

  it('puts a dragged card before or after the card under it, at a window’s end, or in a new window', async () => {
    const api = fakeApi()
    render(<TabOverview api={api} />)
    await screen.findByRole('heading', { name: 'Settings' })
    const card = (id: number) => document.querySelector(`[data-tab-id="${id}"]`)!
    vi.spyOn(card(11), 'getBoundingClientRect').mockReturnValue({ left: 400, width: 300, top: 0, height: 200 } as DOMRect)
    // Its left half: before it; its right half: after it.
    expect(dropTarget(card(11).querySelector('h3'), 450)).toEqual({ windowId: 1, index: 1 })
    expect(dropTarget(card(11), 650)).toEqual({ windowId: 1, index: 2 })
    // Beside the cards in the other window's section: its end.
    expect(dropTarget(screen.getByRole('region', { name: 'Window 2' }), 0)).toEqual({ windowId: 2, index: 1 })
    // Nowhere in particular: nothing.
    expect(dropTarget(screen.getByTestId('tab-overview'), 0)).toBeNull()
    const zone = document.createElement('div')
    zone.setAttribute('data-new-window', '')
    expect(dropTarget(zone, 0)).toEqual({ windowId: null, index: 0 })
  })

  it('a drag moves the tab where it was dropped, and is no click', async () => {
    const api = fakeApi()
    render(<TabOverview api={api} />)
    const settings = await screen.findByRole('heading', { name: 'Settings' })
    const target = document.querySelector('[data-tab-id="20"]')!
    const at = vi.fn(() => target)
    Object.defineProperty(document, 'elementFromPoint', { value: at, configurable: true })
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 300, top: 0, height: 200 } as DOMRect)
    fireEvent.pointerDown(settings, { button: 0, clientX: 10, clientY: 10, pointerId: 1 })
    fireEvent.pointerMove(window, { clientX: 40, clientY: 400, pointerId: 1 })
    expect(await screen.findByText('New window')).toBeTruthy()
    fireEvent.pointerMove(window, { clientX: 250, clientY: 420, pointerId: 1 })
    fireEvent.pointerUp(window, { clientX: 250, clientY: 420, pointerId: 1 })
    fireEvent.click(settings)
    // Dropped on the right half of Window 2's only tab: after it.
    expect(api.move).toHaveBeenCalledWith(10, 2, 1)
    expect(api.select).not.toHaveBeenCalled()
    // A click after that is a click again.
    fireEvent.click(settings)
    expect(api.select).toHaveBeenCalledWith(10)
  })

  it('labels every card with a key, by window, and the key goes to that tab', async () => {
    const api = fakeApi()
    render(<TabOverview api={api} />)
    await screen.findByRole('heading', { name: 'Settings' })
    expect(screen.getAllByTestId('tab-key').map((k) => k.textContent)).toEqual(['1', '2', 'q'])
    fireEvent.keyDown(window, { key: 'q' })
    expect(api.select).toHaveBeenLastCalledWith(20)
    fireEvent.keyDown(window, { key: '2' })
    expect(api.select).toHaveBeenLastCalledWith(11)
    // Shifted, it's the same key; with ⌘ it's a shortcut, not a tab.
    fireEvent.keyDown(window, { key: 'Q' })
    expect(api.select).toHaveBeenLastCalledWith(20)
    fireEvent.keyDown(window, { key: '1', metaKey: true })
    fireEvent.keyDown(window, { key: '9' })
    expect(api.select).toHaveBeenCalledTimes(3)
  })

  it('gives keys row by row, as far as each row goes', () => {
    const win = (n: number, from: number) => ({ tabs: Array.from({ length: n }, (_, i) => ({ id: from + i })) })
    const keys = tabKeys([win(12, 0), win(2, 100), win(1, 200), win(8, 300), win(1, 400)])
    expect([0, 9, 10, 11].map((id) => keys.get(id))).toEqual(['1', '0', undefined, undefined])
    expect([100, 101, 200].map((id) => keys.get(id))).toEqual(['q', 'w', 'a'])
    expect([300, 306, 307, 400].map((id) => keys.get(id))).toEqual(['z', 'm', undefined, undefined])
  })
})
