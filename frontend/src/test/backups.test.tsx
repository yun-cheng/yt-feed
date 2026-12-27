/** The library's backups in Settings (components/Backups.tsx). */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Backups from '../components/Backups'

const api = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../lib/api', () => api)

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const daily = { name: 'ytfeed-20261227T090000Z-daily.zip', made_at: 1798362000, reason: 'daily', size: 25_400_000 }

let backups: unknown[] = []
let make: () => Response
let restore: () => Response
let sent: unknown = null
let restored: number | null = null
const reload = vi.fn()

beforeEach(() => {
  backups = [daily]
  sent = null
  restored = null
  reload.mockReset()
  vi.stubGlobal('location', { ...window.location, reload })
  make = () => { backups = [{ ...daily, name: 'x', reason: 'manual' }, daily]; return ok({}) }
  restore = () => ok({ restarting: true })
  api.apiFetch.mockImplementation(async (url: string, opts?: { method?: string; body?: string }) => {
    if (url === '/api/backups/restore') { sent = JSON.parse(opts!.body!); return restore() }
    if (opts?.method === 'POST') return make()
    return ok({ backups, folder: '/data/backups', restored })
  })
})
afterEach(() => { vi.unstubAllGlobals(); api.apiFetch.mockReset() })

describe('Backups', () => {
  it('lists them, and makes one now', async () => {
    render(<Backups />)
    expect(await screen.findByText('Daily · 25 MB')).toBeTruthy()
    fireEvent.click(screen.getByText('Back up now'))
    expect(await screen.findByText('You made it · 25 MB')).toBeTruthy()
  })

  it('says why one couldn\'t be made', async () => {
    make = () => ok({ detail: "There isn't enough free space on the disk for a backup." }, 500)
    render(<Backups />)
    fireEvent.click(await screen.findByText('Back up now'))
    expect(await screen.findByText(/enough free space/)).toBeTruthy()
  })

  it('asks before going back to one, saying what that does', async () => {
    render(<Backups />)
    fireEvent.click(await screen.findByText('Restore…'))
    expect(screen.getByText(/What you have now is saved as a backup first/)).toBeTruthy()
    expect(sent).toBeNull()
    fireEvent.click(screen.getByText('Cancel'))
    fireEvent.click(screen.getByText('Restore…'))
    await act(async () => { fireEvent.click(screen.getByText('Restore this backup')) })
    expect(sent).toEqual({ name: daily.name })
    expect(await screen.findByText(/YT Feed restarts by itself/)).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
    restored = 5 // it went in
    await vi.waitFor(() => expect(reload).toHaveBeenCalled(), { timeout: 3000 })
  })

  it('on a server, says it needs the restart', async () => {
    restore = () => ok({ restarting: false })
    render(<Backups />)
    fireEvent.click(await screen.findByText('Restore…'))
    await act(async () => { fireEvent.click(screen.getByText('Restore this backup')) })
    expect(await screen.findByText(/Restart the YT Feed server/)).toBeTruthy()
  })
})
