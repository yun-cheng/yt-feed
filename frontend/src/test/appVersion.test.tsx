/** The version and updates at the foot of Settings, in the Mac app only. */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AppVersion from '../components/AppVersion'
import type { DesktopApp, UpdateState } from '../lib/desktopApp'

function mac(updates: UpdateState | null, checkAnswer: UpdateState = { phase: 'idle' }) {
  let push: (s: UpdateState) => void = () => {}
  const app: DesktopApp = {
    info: vi.fn(async () => ({ version: '2026.12.17.3', updates })),
    checkForUpdates: vi.fn(async () => checkAnswer),
    restartToUpdate: vi.fn(async () => {}),
    openDownloadPage: vi.fn(async () => {}),
    onUpdateState: vi.fn((cb) => { push = cb; return () => {} }),
  }
  ;(window as unknown as { ytfeedApp?: DesktopApp }).ytfeedApp = app
  return { app, push: (s: UpdateState) => act(() => push(s)) }
}

afterEach(() => { delete (window as unknown as { ytfeedApp?: DesktopApp }).ytfeedApp })

describe('AppVersion', () => {
  it('shows nothing in a browser', () => {
    const { container } = render(<AppVersion />)
    expect(container.innerHTML).toBe('')
  })

  it('shows the version, and a check you ask for says when there is nothing new', async () => {
    const { app } = mac({ phase: 'idle' })
    render(<AppVersion />)
    expect(await screen.findByText('YT Feed 2026.12.17.3')).toBeTruthy()
    expect(screen.queryByText('YT Feed is up to date.')).toBeNull()
    fireEvent.click(screen.getByText('Check for Updates'))
    expect(await screen.findByText('YT Feed is up to date.')).toBeTruthy()
    expect(app.checkForUpdates).toHaveBeenCalledOnce()
  })

  it('follows the update as it downloads, then offers the restart', async () => {
    const { app, push } = mac({ phase: 'idle' })
    render(<AppVersion />)
    await screen.findByText('YT Feed 2026.12.17.3')
    push({ phase: 'downloading', name: '2026.12.17.4', version: '2026.12.17-4' })
    expect(screen.getByText('Downloading 2026.12.17.4…')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    push({ phase: 'ready', name: '2026.12.17.4', version: '2026.12.17-4' })
    fireEvent.click(screen.getByText('Restart to Update'))
    expect(app.restartToUpdate).toHaveBeenCalledOnce()
  })

  it('a copy that can\'t replace itself offers the download', async () => {
    const { app } = mac({ phase: 'available', name: '2026.12.17.4', version: '2026.12.17-4' })
    render(<AppVersion />)
    fireEvent.click(await screen.findByText('Download'))
    expect(app.openDownloadPage).toHaveBeenCalledOnce()
  })

  it('says why a check failed, and tries again', async () => {
    const { app } = mac({ phase: 'error', error: 'HTTP 503' }, { phase: 'idle' })
    render(<AppVersion />)
    expect(await screen.findByText('Couldn’t check for updates: HTTP 503')).toBeTruthy()
    fireEvent.click(screen.getByText('Try Again'))
    expect(await screen.findByText('YT Feed is up to date.')).toBeTruthy()
    expect(app.checkForUpdates).toHaveBeenCalledOnce()
  })

  it('a copy run from the repository shows its version and no button', async () => {
    mac(null)
    render(<AppVersion />)
    expect(await screen.findByText('YT Feed 2026.12.17.3')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('goes back to the version before, after asking', async () => {
    const { app } = mac({ phase: 'idle' })
    app.info = vi.fn(async () => ({ version: '2026.12.17.3', updates: { phase: 'idle' as const }, previous: '2026.12.16' }))
    app.goBack = vi.fn(async () => { throw new Error('it is damaged') })
    render(<AppVersion />)
    fireEvent.click(await screen.findByText('Go back to 2026.12.16…'))
    expect(screen.getByText(/Your library stays as it is/)).toBeTruthy()
    expect(app.goBack).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Go back'))
    expect(await screen.findByText('Couldn’t go back: it is damaged')).toBeTruthy()
  })

  it('leaves the version you went back from alone until you ask for it', async () => {
    const { app } = mac({ phase: 'skipped', name: '2026.12.18', version: '2026.12.18' })
    render(<AppVersion />)
    expect(await screen.findByText(/the version you went back from/)).toBeTruthy()
    fireEvent.click(screen.getByText('Update to 2026.12.18'))
    await act(async () => {})
    expect(app.checkForUpdates).toHaveBeenCalledWith(true)
  })
})
