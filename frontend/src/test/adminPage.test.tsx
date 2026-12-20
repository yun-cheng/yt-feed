/**
 * The Admin page (components/AdminPage.tsx): friends added by Google email,
 * sharing AI per person; and the friend's side, signing in with Google from
 * Settings (components/SyncSignIn.tsx).
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AdminPage from '../components/AdminPage'
import SyncSignIn from '../components/SyncSignIn'

type Call = { url: string, method: string, body: Record<string, unknown> | undefined }
type Reply = (body: Record<string, unknown> | undefined, url: string) => Response | undefined

function server(routes: Record<string, Reply>) {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method || 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method, body })
    const key = Object.keys(routes).find((k) => {
      const [m, prefix] = k.split(' ')
      return m === method && (url === prefix || (prefix.endsWith('/') && url.startsWith(prefix)))
    })
    return (key && routes[key](body, url)) || new Response('{}', { status: 404 })
  }))
  return calls
}
const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })

const me = () => ({ id: 'me', name: 'Zeke', email: null, signed_in: true, rows: 3620, ai_allowed: false, ai_cap_usd: 0, ai_spent_usd: 0, ai_requests: 0, is_you: true })
const friend = () => ({ id: 'f1', name: 'friend@example.com', email: 'friend@example.com', signed_in: false, rows: 0, ai_allowed: true, ai_cap_usd: 5, ai_spent_usd: 1.5, ai_requests: 30, is_you: false })

function admin(accounts: Record<string, unknown>[]) {
  return server({
    'GET /api/sync/admin': () => ok({ enabled: true, url: 'https://sync.example' }),
    'GET /api/sync/accounts': () => ok({ accounts }),
    'POST /api/sync/accounts': (b) => {
      accounts.push({ ...friend(), id: 'new', email: b!.email, name: b!.email, ai_cap_usd: b!.ai_cap_usd })
      return ok({ accounts }, 200)
    },
    'PATCH /api/sync/accounts/': (b, url) => {
      Object.assign(accounts.find((a) => url.endsWith(`/${a.id}`))!, b)
      return ok({ accounts })
    },
  })
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('the Admin page', () => {
  it('shows the address to send, and who has access', async () => {
    admin([me(), friend()])
    render(<AdminPage />)
    expect(await screen.findByText('https://sync.example')).toBeTruthy()
    expect(await screen.findByText('friend@example.com')).toBeTruthy()
    expect(screen.getByText(/Hasn’t signed in yet/)).toBeTruthy()
    expect(screen.getByText(/\$1\.50 of \$5\.00 this month/)).toBeTruthy()
    // Your own account can't be removed from here: that would wipe your sync.
    expect(screen.getAllByText('Remove')).toHaveLength(1)
    expect(screen.getByText('you')).toBeTruthy()
  })

  it('shares with an email, at the limit you typed', async () => {
    const calls = admin([me()])
    render(<AdminPage />)
    fireEvent.change(await screen.findByPlaceholderText('Their Google email'), { target: { value: 'mum@example.com' } })
    const limits = screen.getAllByLabelText('Monthly limit (US$)')
    fireEvent.change(limits[0], { target: { value: '3' } })
    fireEvent.click(screen.getByText('Share'))
    await waitFor(() => expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ email: 'mum@example.com', ai_cap_usd: 3 }))
    expect(await screen.findByText('mum@example.com')).toBeTruthy()
  })

  it('stops sharing AI with one click, and saves a new limit when you leave the field', async () => {
    const calls = admin([friend()])
    render(<AdminPage />)
    fireEvent.click(await screen.findByLabelText('Share AI'))
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ url: '/api/sync/accounts/f1', method: 'PATCH', body: { ai_allowed: false } }))
    fireEvent.click(screen.getByLabelText('Share AI'))
    await screen.findByText(/of \$5\.00 this month/)
    const cap = screen.getAllByLabelText('Monthly limit (US$)')[1]
    fireEvent.change(cap, { target: { value: '12' } })
    fireEvent.blur(cap)
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { ai_cap_usd: 12 } }))
  })
})

describe('attaching a Google email', () => {
  it('gives an account made with a key your email, so Google signs in to it', async () => {
    const calls = admin([me()])
    render(<AdminPage />)
    fireEvent.click(await screen.findByText('Add Google email'))
    fireEvent.change(screen.getByPlaceholderText('Google email'), { target: { value: 'zeke@example.com' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ url: '/api/sync/accounts/me', method: 'PATCH', body: { email: 'zeke@example.com' } }))
    // Shown by its email now, with its name beside it, and nothing left to add.
    expect(await screen.findByText('zeke@example.com')).toBeTruthy()
    expect(screen.getByText('Zeke')).toBeTruthy()
    expect(screen.queryByText('Add Google email')).toBeNull()
  })
})

describe('signing in with Google', () => {
  it('opens Google, waits, and says who you are once the key is saved', async () => {
    let signedIn = false
    server({
      'POST /api/sync/google/start': () => ok({ login: 'L1', url: 'https://accounts.google.com/x' }),
      'POST /api/sync/google/finish': () => ok(signedIn ? { pending: false, email: 'friend@example.com' } : { pending: true }),
    })
    const open = vi.fn()
    vi.stubGlobal('open', open)
    const onSignedIn = vi.fn()
    render(<SyncSignIn onSignedIn={onSignedIn} />)
    fireEvent.click(screen.getByText('Sign in with Google'))
    await screen.findByText(/Finish signing in with Google/)
    expect(open).toHaveBeenCalledWith('https://accounts.google.com/x', '_blank', 'noopener')
    signedIn = true
    expect(await screen.findByText('Signed in as friend@example.com.', {}, { timeout: 5000 })).toBeTruthy()
    expect(onSignedIn).toHaveBeenCalled()
  })

  it('says so when the email is not on the list', async () => {
    server({
      'POST /api/sync/google/start': () => ok({ login: 'L2', url: 'https://accounts.google.com/x' }),
      'POST /api/sync/google/finish': () => ok({ detail: { text: "stranger@example.com isn't on this sync server's list", not_listed: 'stranger@example.com' } }, 403),
    })
    vi.stubGlobal('open', vi.fn())
    const onSignedIn = vi.fn()
    render(<SyncSignIn onSignedIn={onSignedIn} />)
    fireEvent.click(screen.getByText('Sign in with Google'))
    // Who to ask, and that signing in again works once they've added it.
    expect(await screen.findByText('Waiting to be added', {}, { timeout: 5000 })).toBeTruthy()
    expect(screen.getByText(/stranger@example.com isn’t on this sync server yet\. Ask the person who runs it to add it on their Admin page/)).toBeTruthy()
    expect(screen.getByText('Sign in with Google')).toBeTruthy()
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('shows any other refusal as it came', async () => {
    server({
      'POST /api/sync/google/start': () => ok({ login: 'L3', url: 'https://accounts.google.com/x' }),
      'POST /api/sync/google/finish': () => ok({ detail: 'sign-in was cancelled' }, 403),
    })
    vi.stubGlobal('open', vi.fn())
    render(<SyncSignIn onSignedIn={() => {}} />)
    fireEvent.click(screen.getByText('Sign in with Google'))
    expect(await screen.findByText('sign-in was cancelled', {}, { timeout: 5000 })).toBeTruthy()
  })
})
