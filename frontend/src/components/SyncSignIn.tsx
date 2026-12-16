import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import { t } from '../lib/i18n'

const POLL_MS = 2000
const GIVE_UP_MS = 10 * 60 * 1000

/**
 * Sign in to a sync server someone shares with you, with the Google account
 * they added. Google's page opens in the browser; this waits for the backend
 * to collect this Mac's key, which it saves as the sync key itself, so the
 * key never passes through the page or the browser.
 */
export default function SyncSignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [state, setState] = useState<'idle' | 'waiting' | 'done'>('idle')
  const [url, setUrl] = useState('')
  const [who, setWho] = useState('')
  const [error, setError] = useState('')
  const stop = useRef<() => void>(() => {})

  useEffect(() => () => stop.current(), [])

  async function start() {
    setError('')
    const res = await apiFetch('/api/sync/google/start', { method: 'POST', quiet: true })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) { setError(body?.detail || `HTTP ${res.status}`); return }
    setUrl(body.url)
    setState('waiting')
    window.open(body.url, '_blank', 'noopener')

    const began = Date.now()
    let timer = 0
    let cancelled = false
    stop.current = () => { cancelled = true; window.clearTimeout(timer) }
    const poll = async () => {
      if (cancelled) return
      if (Date.now() - began > GIVE_UP_MS) {
        setState('idle'); setError(t('The sign-in timed out. Try again.')); return
      }
      const r = await apiFetch('/api/sync/google/finish', {
        method: 'POST', quiet: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: body.login }),
      }).catch(() => null)
      if (cancelled) return
      const d = r ? await r.json().catch(() => ({})) : {}
      if (r?.ok && !d.pending) {
        setWho(d.email || d.name || ''); setState('done'); onSignedIn(); return
      }
      if (r && !r.ok) { setState('idle'); setError(d?.detail || `HTTP ${r.status}`); return }
      timer = window.setTimeout(poll, POLL_MS)
    }
    timer = window.setTimeout(poll, POLL_MS)
  }

  return (
    <div className="mt-2">
      {state === 'done' ? (
        <p className="text-xs text-shade-dd">{t('Signed in as {who}.', { who })}</p>
      ) : state === 'waiting' ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-shade-aa">
          <span>{t('Finish signing in with Google in your browser…')}</span>
          <a href={url} target="_blank" rel="noopener noreferrer" className="text-shade-dd underline">
            {t('Open it again')}
          </a>
          <button
            onClick={() => { stop.current(); setState('idle') }}
            className="cursor-pointer text-shade-99 hover:text-white"
          >
            {t('Cancel')}
          </button>
        </div>
      ) : (
        <>
          <button
            onClick={() => void start()}
            className="cursor-pointer rounded-full bg-white px-4 py-1.5 text-xs font-medium text-black"
          >
            {t('Sign in with Google')}
          </button>
          <p className="mt-1 text-xs text-shade-99">
            {t('If someone shares their sync server with you, sign in with the Google account they added instead of entering a key.')}
          </p>
        </>
      )}
      {error && <p className="mt-1 text-xs text-tint-e0a0a0">{error}</p>}
    </div>
  )
}
