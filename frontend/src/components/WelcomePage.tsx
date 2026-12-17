/**
 * The Mac app's first screen, until it's connected to a sync server.
 *
 * The app is used through a sync server: it brings your channels, history and
 * notes, and the AI its owner shares. So a new install opens here rather than
 * on an empty feed. The address starts at the default server (or what's set);
 * the usual way in is Google, with the account the server's owner added on
 * their Admin page. Someone running their own server, made with the setup
 * script, connects with its sync key instead. Once connected this never shows
 * again (GET /api/sync/welcome), and the app works offline from then on.
 */
import { useState } from 'react'
import { apiFetch } from '../lib/api'
import { t } from '../lib/i18n'
import SyncSignIn from './SyncSignIn'

async function save(values: Record<string, string>): Promise<string | null> {
  const res = await apiFetch('/api/settings', {
    method: 'PUT',
    quiet: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values }),
  }).catch(() => null)
  if (res?.ok) return null
  const body = res ? await res.json().catch(() => ({})) : {}
  return body?.detail || t('Could not save it.')
}

const ROUND_POLL_MS = 1000
const ROUND_GIVE_UP_MS = 2 * 60 * 1000

/** Resolves once a sync round has finished after `since` (seconds), or after
 *  two minutes. The app reads your presets, playlists and Watch Later once, as
 *  it opens: opened before the first round, it showed them empty. */
async function firstRound(since: number): Promise<void> {
  const began = Date.now()
  while (Date.now() - began < ROUND_GIVE_UP_MS) {
    const res = await apiFetch('/api/sync/status', { quiet: true }).catch(() => null)
    const s = res?.ok ? await res.json().catch(() => null) : null
    if (s?.last_ok && s.last_ok >= since) return
    await new Promise((r) => window.setTimeout(r, ROUND_POLL_MS))
  }
}

export default function WelcomePage({ initialUrl, onDone }: { initialUrl: string; onDone: () => void }) {
  const [url, setUrl] = useState(initialUrl)
  const [error, setError] = useState('')
  const [withKey, setWithKey] = useState(false)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [arriving, setArriving] = useState(false)

  /** Connected: wait for your data, then open the app. */
  async function connected(since: number) {
    setArriving(true)
    await firstRound(since)
    onDone()
  }

  const address = url.trim().replace(/\/+$/, '')

  /** Saves the address if it was changed; false (with the reason shown) if
   *  it can't be used. */
  async function saveUrl(): Promise<boolean> {
    setError('')
    if (!/^https?:\/\/\S+$/.test(address)) {
      setError(t('Enter the sync server’s address, starting with https://'))
      return false
    }
    if (address === initialUrl.replace(/\/+$/, '')) return true
    const problem = await save({ sync_url: address })
    if (problem) { setError(problem); return false }
    return true
  }

  async function connectWithKey() {
    if (!(await saveUrl())) return
    setBusy(true)
    try {
      const since = Date.now() / 1000
      const problem = await save({ sync_key: key.trim() })
      if (problem) { setError(problem); return }
      const res = await apiFetch('/api/settings/test/sync_key', { method: 'POST', quiet: true }).catch(() => null)
      const result = res?.ok ? await res.json().catch(() => null) : null
      if (result?.ok) { await connected(since); return }
      // A key the server refuses mustn't count as connected.
      await save({ sync_key: '' })
      setError(result?.text || t('Could not run the check.'))
    } finally {
      setBusy(false)
    }
  }

  if (arriving) {
    return (
      <div className="flex h-dvh items-center justify-center bg-shade-0f px-6">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-white">YT Feed</h1>
          <p className="mt-3 text-sm text-shade-aa">{t('Bringing in your data…')}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-dvh items-center justify-center bg-shade-0f px-6">
      <div className="w-full max-w-sm">
        <h1 className="text-center text-2xl font-bold text-white">YT Feed</h1>
        <p className="mt-2 text-center text-sm leading-relaxed text-shade-aa">
          {t('Sign in to your sync server to start. It brings your channels, history and notes, and keeps them the same on each of your Macs.')}
        </p>

        <label className="mt-8 block text-xs font-medium uppercase tracking-wide text-shade-99" htmlFor="welcome-sync-url">
          {t('Sync server')}
        </label>
        <input
          id="welcome-sync-url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          className="mt-1.5 w-full rounded-lg border border-shade-3f bg-shade-1c px-3 py-2 font-mono text-xs text-white placeholder:text-shade-88 disabled:opacity-50"
        />

        {withKey ? (
          <div className="mt-4">
            <label className="block text-xs font-medium uppercase tracking-wide text-shade-99" htmlFor="welcome-sync-key">
              {t('Sync key')}
            </label>
            <input
              id="welcome-sync-key"
              type="password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              className="mt-1.5 w-full rounded-lg border border-shade-3f bg-shade-1c px-3 py-2 font-mono text-xs text-white disabled:opacity-50"
            />
            <div className="mt-3 flex items-center gap-3">
              <button
                disabled={busy || !key.trim()}
                onClick={() => void connectWithKey()}
                className="cursor-pointer rounded-full bg-white px-4 py-1.5 text-xs font-medium text-black disabled:cursor-default disabled:opacity-40"
              >
                {busy ? t('Checking…') : t('Connect')}
              </button>
              <button
                disabled={busy}
                onClick={() => { setWithKey(false); setError('') }}
                className="cursor-pointer text-xs text-shade-99 hover:text-white"
              >
                {t('Sign in with Google instead')}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-4">
            <SyncSignIn bare beforeStart={saveUrl} onSignedIn={() => void connected(Date.now() / 1000 - 1)} />
            <p className="mt-3 text-xs leading-relaxed text-shade-99">
              {t('Use the Google account the server’s owner added for you.')}
            </p>
            <button
              onClick={() => { setWithKey(true); setError('') }}
              className="mt-3 cursor-pointer text-xs text-shade-99 underline underline-offset-4 hover:text-white"
            >
              {t('Running your own server? Use its sync key')}
            </button>
          </div>
        )}

        {error && <p className="mt-3 text-xs text-tint-e0a0a0">{error}</p>}
      </div>
    </div>
  )
}
