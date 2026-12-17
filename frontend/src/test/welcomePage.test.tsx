/**
 * The Mac app's welcome screen (components/WelcomePage.tsx), shown by
 * SignInGate until the app is connected to a sync server.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SignInGate from '../components/SignInGate'

type Call = { url: string, method: string, body: Record<string, unknown> | undefined }

function server(routes: Record<string, (body: Record<string, unknown> | undefined) => Response>) {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method || 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method, body })
    const route = routes[`${method} ${url}`]
    return route ? route(body) : new Response('{}', { status: 404 })
  }))
  return calls
}
const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const DEFAULT = 'https://ytfeed-sync.example.workers.dev'

/** A Mac app not yet connected; `connected` flips what /welcome answers, and
 *  `synced` says a sync round has finished since. */
function app(extra: Record<string, (body: Record<string, unknown> | undefined) => Response> = {}) {
  const state = { connected: false, synced: true }
  const calls = server({
    'GET /api/auth/me': () => ok({ signed_in: true, resolved: true }),
    'GET /api/sync/welcome': () => ok(state.connected ? { show: false, url: '' } : { show: true, url: DEFAULT }),
    'GET /api/sync/status': () => ok({ on: true, text: '', last_ok: state.synced ? Date.now() / 1000 + 5 : null }),
    'PUT /api/settings': () => ok({ settings: [], values: {} }),
    ...extra,
  })
  render(<SignInGate><p>the feed</p></SignInGate>)
  return { state, calls }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('the welcome screen', () => {
  it('opens on the server address and Google sign-in, not the feed', async () => {
    app()
    expect(await screen.findByText('Sign in with Google')).toBeTruthy()
    expect((screen.getByLabelText('Sync server') as HTMLInputElement).value).toBe(DEFAULT)
    expect(screen.queryByText('the feed')).toBeNull()
  })

  it('opens the app once connected', async () => {
    server({
      'GET /api/auth/me': () => ok({ signed_in: true, resolved: true }),
      'GET /api/sync/welcome': () => ok({ show: false, url: '' }),
    })
    render(<SignInGate><p>the feed</p></SignInGate>)
    expect(await screen.findByText('the feed')).toBeTruthy()
  })

  it('signs in with the default address without saving it', async () => {
    vi.stubGlobal('open', vi.fn())
    const { calls } = app({ 'POST /api/sync/google/start': () => ok({ login: 'L1', url: 'https://accounts.google.com/x' }) })
    fireEvent.click(await screen.findByText('Sign in with Google'))
    await screen.findByText(/Finish signing in with Google/)
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('saves an address you changed before signing in', async () => {
    vi.stubGlobal('open', vi.fn())
    const { calls } = app({ 'POST /api/sync/google/start': () => ok({ login: 'L1', url: 'https://accounts.google.com/x' }) })
    fireEvent.change(await screen.findByLabelText('Sync server'), { target: { value: 'https://mine.example/' } })
    fireEvent.click(screen.getByText('Sign in with Google'))
    await screen.findByText(/Finish signing in with Google/)
    const put = calls.findIndex((c) => c.method === 'PUT')
    const start = calls.findIndex((c) => c.url === '/api/sync/google/start')
    expect(calls[put].body).toEqual({ values: { sync_url: 'https://mine.example' } })
    expect(put).toBeLessThan(start)
  })

  it('refuses an address that isn’t one', async () => {
    const { calls } = app()
    fireEvent.change(await screen.findByLabelText('Sync server'), { target: { value: 'not a server' } })
    fireEvent.click(screen.getByText('Sign in with Google'))
    expect(await screen.findByText(/starting with https:\/\//)).toBeTruthy()
    expect(calls.some((c) => c.url === '/api/sync/google/start')).toBe(false)
  })

  it('connects with a sync key the server accepts', async () => {
    const { state, calls } = app({
      'POST /api/settings/test/sync_key': () => { state.connected = true; return ok({ ok: true, text: 'Connected' }) },
    })
    fireEvent.click(await screen.findByText('Running your own server? Use its sync key'))
    fireEvent.change(screen.getByLabelText('Sync key'), { target: { value: 'ytf_secret' } })
    fireEvent.click(screen.getByText('Connect'))
    expect(await screen.findByText('the feed')).toBeTruthy()
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ values: { sync_key: 'ytf_secret' } })
  })

  it('opens the app only once your data has come in', async () => {
    vi.stubGlobal('open', vi.fn())
    let signedIn = false
    const { state } = app({
      'POST /api/sync/google/start': () => ok({ login: 'L1', url: 'https://accounts.google.com/x' }),
      'POST /api/sync/google/finish': () => {
        if (!signedIn) return ok({ pending: true })
        state.connected = true
        return ok({ pending: false, email: 'me@example.com' })
      },
    })
    state.synced = false
    fireEvent.click(await screen.findByText('Sign in with Google'))
    await screen.findByText(/Finish signing in with Google/)
    signedIn = true
    // The app reads its lists once as it opens: not before the first round.
    expect(await screen.findByText('Bringing in your data…', {}, { timeout: 5000 })).toBeTruthy()
    await new Promise((r) => setTimeout(r, 1500))
    expect(screen.queryByText('the feed')).toBeNull()
    state.synced = true
    expect(await screen.findByText('the feed', {}, { timeout: 5000 })).toBeTruthy()
  })

  it('forgets a sync key the server refuses, and says why', async () => {
    const { calls } = app({
      'POST /api/settings/test/sync_key': () => ok({ ok: false, text: 'The server doesn’t know this key.' }),
    })
    fireEvent.click(await screen.findByText('Running your own server? Use its sync key'))
    fireEvent.change(screen.getByLabelText('Sync key'), { target: { value: 'ytf_wrong' } })
    fireEvent.click(screen.getByText('Connect'))
    expect(await screen.findByText('The server doesn’t know this key.')).toBeTruthy()
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([
      { values: { sync_key: 'ytf_wrong' } }, { values: { sync_key: '' } },
    ]))
    expect(screen.queryByText('the feed')).toBeNull()
  })
})
