/**
 * Settings as layers (components/SettingsPage.tsx): a list of sections, each
 * its own page at /settings/<section>, and the keys only for the owner.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsPage from '../components/SettingsPage'

const spec = [
  { key: 'theme', type: 'choice', label: 'Theme', description: 'd', group: 'Appearance', scope: 'user',
    options: [{ value: 'dark', label: 'Dark' }] },
  { key: 'app_language', type: 'choice', label: 'App language', description: 'd', group: 'Language', scope: 'user',
    options: [{ value: 'en', label: 'English' }] },
  { key: 'openrouter_api_key', type: 'secret', label: 'OpenRouter API key', description: 'd', group: 'Services', scope: 'app' },
  { key: 'sync_url', type: 'secret', label: 'Sync server', description: 'd', group: 'Sync', scope: 'app' },
]

function serve(owner: boolean) {
  const settings = owner ? spec : spec.filter((s) => s.type !== 'secret')
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
    if (String(url) === '/api/settings') return new Response(JSON.stringify({ settings, values: { theme: 'dark', app_language: 'en' }, owner }))
    if (String(url) === '/api/users') return new Response('[]')
    return new Response('{}', { status: 404 })
  }))
}

afterEach(() => { vi.unstubAllGlobals(); window.history.pushState(null, '', '/') })

describe('settings, in layers', () => {
  it('opens on a list of sections, yours first and the keys after', async () => {
    window.history.pushState(null, '', '/settings')
    serve(true)
    render(<SettingsPage />)
    await screen.findByText('Appearance')
    const rows = screen.getAllByRole('button').map((b) => b.textContent)
    expect(rows.map((r) => r!.replace(/›$/, ''))).toEqual([
      'AppearanceTheme', 'LanguageApp language', 'SyncSync server', 'ServicesOpenRouter API key',
      'BackupsDaily copies of your library, and going back to one',
      'API usageYouTube Data API · AI (OpenRouter)', 'People',
    ])
    // Nothing from inside a section is on the list itself.
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('goes into a section and back out', async () => {
    window.history.pushState(null, '', '/settings')
    serve(true)
    render(<SettingsPage />)
    fireEvent.click(await screen.findByText('Language'))
    expect(window.location.pathname).toBe('/settings/language')
    expect(await screen.findByRole('combobox')).toBeTruthy()
    expect(screen.queryByText('Theme')).toBeNull()
    fireEvent.click(screen.getByText(/‹ Settings/))
    // Back is the browser's back; the page follows it.
    await new Promise((r) => setTimeout(r, 50))
    expect(window.location.pathname).toBe('/settings')
    expect(await screen.findByText('Appearance')).toBeTruthy()
  })

  it('opens straight on a section from its address', async () => {
    window.history.pushState(null, '', '/settings/sync')
    serve(true)
    render(<SettingsPage />)
    expect(await screen.findByRole('heading', { name: 'Sync' })).toBeTruthy()
    expect(screen.getByText('Sync server')).toBeTruthy()
  })

  it('shows someone who is not the owner only their own sections', async () => {
    window.history.pushState(null, '', '/settings')
    serve(false)
    render(<SettingsPage />)
    await screen.findByText('Appearance')
    expect(screen.queryByText('Services')).toBeNull()
    expect(screen.queryByText('Sync')).toBeNull()
    expect(screen.queryByText('API usage')).toBeNull()
    expect(screen.queryByText('People')).toBeNull()
  })
})
