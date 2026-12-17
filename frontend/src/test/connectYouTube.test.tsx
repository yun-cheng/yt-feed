/** Connect YouTube through the sync server, on a Mac with no Google client. */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ConnectYouTube from '../components/ConnectYouTube'

const api = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../lib/api', () => api)

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const status = (extra = {}) => ({ state: 'idle', own_token: false, sync: true, connected_until: null, ...extra })

function server(routes: Record<string, () => Response>) {
  api.apiFetch.mockImplementation(async (url: string) => {
    const answer = routes[url]
    if (!answer) throw new Error(`unexpected ${url}`)
    return answer()
  })
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.spyOn(window, 'open').mockImplementation(() => null)
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); api.apiFetch.mockReset() })

describe('ConnectYouTube', () => {
  it('is hidden without a sync server, or where YouTube is signed in already', async () => {
    for (const s of [status({ sync: false }), status({ own_token: true })]) {
      server({ '/api/sync/youtube/status': () => ok(s) })
      const { container, unmount } = render(<ConnectYouTube heading />)
      await act(async () => {})
      expect(container.innerHTML).toBe('')
      unmount()
    }
  })

  it('opens Google\'s page, waits, then follows the subscriptions in', async () => {
    let now = status()
    let finishes = 0
    server({
      '/api/sync/youtube/status': () => ok(now),
      '/api/sync/youtube/start': () => ok({ link: 'L1', url: 'https://accounts.google.com/x' }),
      '/api/sync/youtube/finish': () => (++finishes < 2 ? ok({ pending: true }) : ok({ pending: false })),
    })
    const connected = vi.fn()
    render(<ConnectYouTube heading onConnected={connected} />)
    fireEvent.click(await screen.findByText('Connect YouTube'))
    expect(await screen.findByText('Allow YouTube in your browser…')).toBeTruthy()
    expect(window.open).toHaveBeenCalledWith('https://accounts.google.com/x', '_blank', 'noopener')

    now = status({ state: 'importing' })
    await act(async () => { await vi.advanceTimersByTimeAsync(4100) })
    expect(connected).toHaveBeenCalledOnce()
    expect(await screen.findByText('Bringing in your subscriptions…')).toBeTruthy()

    now = status({ state: 'done', subscriptions: 120, added: 7 })
    await act(async () => { await vi.advanceTimersByTimeAsync(2100) })
    expect(await screen.findByText('120 subscriptions, 7 of them new.')).toBeTruthy()
  })

  it('says what went wrong on Google\'s page', async () => {
    server({
      '/api/sync/youtube/status': () => ok(status()),
      '/api/sync/youtube/start': () => ok({ link: 'L1', url: 'https://accounts.google.com/x' }),
      '/api/sync/youtube/finish': () => ok({ detail: 'YouTube wasn’t ticked on Google’s page. Start again and leave it ticked.' }, 403),
    })
    render(<ConnectYouTube compact />)
    fireEvent.click(await screen.findByText('Connect YouTube'))
    await act(async () => { await vi.advanceTimersByTimeAsync(2100) })
    expect(await screen.findByText(/leave it ticked/)).toBeTruthy()
    expect(screen.getByText('Connect YouTube')).toBeTruthy()
  })
})
