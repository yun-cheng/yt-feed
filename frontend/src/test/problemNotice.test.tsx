/** The line at the top when something behind the app has stopped working
 *  (components/ProblemNotice.tsx). */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ProblemNotice from '../components/ProblemNotice'

const api = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../lib/api', () => api)

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const HOUR = 60 * 60 * 1000
const since = () => Date.now() / 1000 - 3 * 3600

let problems: unknown[] = []
let restored: number | null = null
let down = false
let posts: string[] = []
const reload = vi.fn()

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  problems = []; restored = null; down = false; posts = []
  localStorage.clear()
  reload.mockReset()
  vi.stubGlobal('location', { ...window.location, reload })
  api.apiFetch.mockImplementation(async (url: string, opts?: { method?: string }) => {
    if (down) throw new TypeError('Failed to fetch')
    if (opts?.method === 'POST') { posts.push(url); return ok({}) }
    return ok({ problems, restored })
  })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); api.apiFetch.mockReset() })

const show = async () => {
  const open = vi.fn()
  const view = render(<ProblemNotice onOpenSettings={open} />)
  await pass(10)
  return { open, ...view }
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

describe('ProblemNotice', () => {
  it('says nothing while everything works', async () => {
    const { container } = await show()
    expect(container.innerHTML).toBe('')
  })

  it('says what stopped, since when, and goes away once the button has mended it', async () => {
    problems = [{ id: 'sync', since: since(), detail: 'the server answered 500' }]
    await show()
    expect(screen.getByText(/Sync stopped working 3h ago/)).toBeTruthy()
    problems = []
    fireEvent.click(screen.getByText('Try now'))
    await pass(10)
    expect(posts).toEqual(['/api/sync/now'])
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('offers the button again when trying didn\'t help', async () => {
    problems = [{ id: 'sync', since: since() }]
    await show()
    fireEvent.click(screen.getByText('Try now'))
    await pass(10)
    expect((screen.getByText('Try now') as HTMLButtonElement).disabled).toBe(false)
  })

  it('watches a scan it started, which answers before it has finished', async () => {
    problems = [{ id: 'scan', since: since() }]
    await show()
    fireEvent.click(screen.getByText('Try now'))
    await pass(10)
    expect(screen.getByText('Trying…')).toBeTruthy()
    problems = []
    await pass(2100)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('opens the settings where it\'s fixed', async () => {
    problems = [{ id: 'sync_key', since: since() }]
    const { open } = await show()
    fireEvent.click(screen.getByText('Open Sync settings'))
    expect(open).toHaveBeenCalledWith('sync')
  })

  it('shows the next one when the first is dismissed, and says it again a day later', async () => {
    problems = [{ id: 'sync', since: since() }, { id: 'backup', since: since(), detail: 'the disk is full' }]
    await show()
    fireEvent.click(screen.getByLabelText('Dismiss'))
    expect(screen.getByText(/couldn’t be backed up: the disk is full/)).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Dismiss'))
    expect(screen.queryByRole('status')).toBeNull()
    await pass(25 * HOUR)
    expect(screen.getByText(/Sync stopped working/)).toBeTruthy()
  })

  it('says once that the library was put back', async () => {
    problems = [{ id: 'recovered', since: since(), made_at: since() }]
    await show()
    fireEvent.click(screen.getByLabelText('Dismiss'))
    await pass(48 * HOUR)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('waits for the backend to come back, saying so', async () => {
    await show()
    down = true
    await pass(60_000)
    expect(screen.queryByRole('status')).toBeNull() // one lost request
    await pass(2100)
    expect(screen.getByText('Reconnecting to YT Feed…')).toBeTruthy()
    down = false
    await pass(2100)
    expect(screen.queryByRole('status')).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })

  it('loads the page again once a backup has gone in', async () => {
    await show()
    restored = 123
    await pass(60_000)
    expect(reload).toHaveBeenCalled()
  })

  it('a tab in the background checks once, and again when you come to it', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await show()
    expect(api.apiFetch).toHaveBeenCalledTimes(1)
    await pass(5 * 60_000)
    expect(api.apiFetch).toHaveBeenCalledTimes(1)
    restored = 123
    hidden.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await pass(10)
    expect(reload).toHaveBeenCalled()
  })

  it('offline explains sync and scans', async () => {
    problems = [{ id: 'sync', since: since() }]
    await show()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => { window.dispatchEvent(new Event('offline')) })
    expect(screen.getByText(/You’re offline/)).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Dismiss'))
    expect(screen.queryByRole('status')).toBeNull()
  })
})
