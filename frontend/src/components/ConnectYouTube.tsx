import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import { t } from '../lib/i18n'
import { isSafeHttpsUrl } from '../lib/links'

const POLL_MS = 2000
const GIVE_UP_MS = 10 * 60 * 1000

type Status = {
  state: 'idle' | 'importing' | 'done' | 'failed'
  subscriptions?: number
  added?: number
  error?: string
  own_token: boolean
  sync: boolean
}

/**
 * Bring in your YouTube subscriptions, and let the playlist importer list your
 * playlists, on a Mac with no Google client of its own. Google's page comes
 * from the sync server; the permission it gives lasts an hour and is held in
 * memory only, so this is a button to press again when you want the latest.
 *
 * Hidden where it would change nothing: without a sync server, or on a copy
 * that signed in to YouTube itself.
 */
export default function ConnectYouTube({ onConnected, compact, heading }: {
  /** Once the permission is here (before the subscriptions are). */
  onConnected?: () => void
  /** Without the line explaining what it does (the dialog says so). */
  compact?: boolean
  /** As a section of its own, titled (Settings). */
  heading?: boolean
}) {
  const [status, setStatus] = useState<Status | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const stop = useRef<() => void>(() => {})

  const read = async () => {
    const r = await apiFetch('/api/sync/youtube/status', { quiet: true }).catch(() => null)
    const d = r?.ok ? await r.json().catch(() => null) : null
    if (d) setStatus(d)
    return d as Status | null
  }

  useEffect(() => {
    void read()
    return () => stop.current()
  }, [])

  // While the subscriptions come in, follow along.
  useEffect(() => {
    if (status?.state !== 'importing') return
    const timer = window.setInterval(() => void read(), POLL_MS)
    return () => window.clearInterval(timer)
  }, [status?.state])

  async function start() {
    setError('')
    const res = await apiFetch('/api/sync/youtube/start', { method: 'POST', quiet: true })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) { setError(body?.detail || `HTTP ${res.status}`); return }
    if (!isSafeHttpsUrl(body?.url)) { setError(t('Invalid sign-in URL.')); return }
    setUrl(body.url)
    setWaiting(true)
    window.open(body.url, '_blank', 'noopener')

    const began = Date.now()
    let timer = 0
    let cancelled = false
    stop.current = () => { cancelled = true; window.clearTimeout(timer) }
    const poll = async () => {
      if (cancelled) return
      if (Date.now() - began > GIVE_UP_MS) {
        setWaiting(false); setError(t('That timed out. Try again.')); return
      }
      const r = await apiFetch('/api/sync/youtube/finish', {
        method: 'POST', quiet: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: body.link }),
      }).catch(() => null)
      if (cancelled) return
      const d = r ? await r.json().catch(() => ({})) : {}
      if (r?.ok && !d.pending) {
        setWaiting(false); onConnected?.(); void read(); return
      }
      if (r && !r.ok) {
        setWaiting(false); setError(typeof d?.detail === 'string' ? d.detail : `HTTP ${r.status}`); return
      }
      timer = window.setTimeout(poll, POLL_MS)
    }
    timer = window.setTimeout(poll, POLL_MS)
  }

  if (!status || !status.sync || status.own_token) return null

  const body = (
    <div className="mt-2">
      {waiting ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-shade-aa">
          <span>{t('Allow YouTube in your browser…')}</span>
          {isSafeHttpsUrl(url) && (
            <a href={url} target="_blank" rel="noopener noreferrer" className="text-shade-dd underline">
              {t('Open it again')}
            </a>
          )}
          <button
            onClick={() => { stop.current(); setWaiting(false) }}
            className="cursor-pointer text-shade-99 hover:text-white"
          >
            {t('Cancel')}
          </button>
        </div>
      ) : status.state === 'importing' ? (
        <p className="text-xs text-shade-aa">{t('Bringing in your subscriptions…')}</p>
      ) : (
        <>
          <button
            onClick={() => void start()}
            className="cursor-pointer rounded-full bg-white px-4 py-1.5 text-xs font-medium text-black"
          >
            {t('Connect YouTube')}
          </button>
          {status.state === 'done' && (
            <p className="mt-1 text-xs text-shade-dd">
              {t('{n} subscriptions, {added} of them new.', { n: status.subscriptions ?? 0, added: status.added ?? 0 })}
            </p>
          )}
          {status.state === 'failed' && status.error && (
            <p className="mt-1 text-xs text-tint-e0a0a0">{status.error}</p>
          )}
          {!compact && (
            <p className="mt-1 text-xs text-shade-99">
              {t('Brings in the channels you subscribe to, and lets you import your playlists for the next hour. Google asks each time; nothing is kept. Press it again to pick up new subscriptions.')}
            </p>
          )}
        </>
      )}
      {error && <p className="mt-1 text-xs text-tint-e0a0a0">{error}</p>}
    </div>
  )
  if (!heading) return body
  return (
    <section className="mb-8">
      <h3 className="text-sm font-medium text-white">{t('YouTube account')}</h3>
      {body}
    </section>
  )
}
