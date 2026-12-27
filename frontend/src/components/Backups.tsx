import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import { locale, t } from '../lib/i18n'

type Backup = { name: string; made_at: number; reason: 'daily' | 'update' | 'manual' | 'restore'; size: number }

// A restore that hasn't gone in by now isn't going to.
const RESTORE_MS = 90_000

function why(reason: Backup['reason']): string {
  switch (reason) {
    case 'daily': return t('Daily')
    case 'update': return t('Before an update')
    case 'manual': return t('You made it')
    case 'restore': return t('Before a restore')
  }
}

const when = (s: number) =>
  new Date(s * 1000).toLocaleString(locale(), { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

const megabytes = (bytes: number) => t('{n} MB', { n: Math.max(1, Math.round(bytes / 1_000_000)) })

/**
 * The library's backups, in Settings: the ones there are, one made now, and
 * going back to one. A restore goes in as the app starts again; this page waits
 * for that and loads anew. Other tabs find out on their own (ProblemNotice).
 */
export default function Backups() {
  const [backups, setBackups] = useState<Backup[] | null>(null)
  const [folder, setFolder] = useState('')
  const [making, setMaking] = useState(false)
  const [asking, setAsking] = useState<string | null>(null)
  // 'here': the app restarts itself. 'later': someone has to restart it.
  const [restoring, setRestoring] = useState<'here' | 'later' | null>(null)
  const [error, setError] = useState('')
  const restored = useRef<number | null>(null)

  const load = useCallback(async () => {
    const r = await apiFetch('/api/backups', { quiet: true }).catch(() => null)
    const d = r?.ok ? await r.json().catch(() => null) : null
    if (!d) { setError(t('Could not load the backups.')); return }
    setBackups(d.backups)
    setFolder(d.folder)
    restored.current = d.restored ?? null
  }, [])
  useEffect(() => { void load() }, [load])

  useEffect(() => {
    if (restoring !== 'here') return
    const watch = window.setInterval(() => {
      void apiFetch('/api/backups', { quiet: true })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (d && (d.restored ?? null) !== restored.current) location.reload() })
        .catch(() => { /* it's restarting */ })
    }, 1000)
    const timer = window.setTimeout(() => {
      setRestoring(null)
      setError(t('The backup didn’t go in. Your library is as it was.'))
    }, RESTORE_MS)
    return () => { window.clearInterval(watch); window.clearTimeout(timer) }
  }, [restoring])

  const failed = async (r: Response | null) => {
    const d = r ? await r.json().catch(() => null) : null
    setError(typeof d?.detail === 'string' ? d.detail : t('That didn’t work. Try again.'))
  }

  const make = async () => {
    setMaking(true)
    setError('')
    const r = await apiFetch('/api/backups', { method: 'POST', quiet: true }).catch(() => null)
    if (r?.ok) await load()
    else await failed(r)
    setMaking(false)
  }

  const restore = async (name: string) => {
    setError('')
    setAsking(null)
    setRestoring('here')
    const r = await apiFetch('/api/backups/restore', {
      method: 'POST', quiet: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }).catch(() => null)
    if (!r?.ok) { setRestoring(null); await failed(r); return }
    const d = await r.json().catch(() => null)
    if (!d?.restarting) setRestoring('later')
  }

  const quiet = 'cursor-pointer rounded-full border border-shade-3f px-3 py-1 text-xs text-shade-dd hover:text-white disabled:cursor-default disabled:opacity-50'
  return (
    <section className="mb-8">
      <p className="text-xs leading-relaxed text-shade-99">
        {t('A copy of your library is made every day, and before each update: the channels you follow, your history, notes, playlists and AI answers. Downloaded videos aren’t in it.')}
        {folder && <>{' '}{t('The copies are kept in this folder:')}{' '}<code className="[overflow-wrap:anywhere]">{folder}</code></>}
      </p>
      <button
        onClick={() => void make()}
        disabled={making || restoring !== null}
        className="mt-3 cursor-pointer rounded-full bg-white px-4 py-1.5 text-xs font-medium text-black disabled:cursor-default disabled:opacity-50"
      >
        {making ? t('Backing up…') : t('Back up now')}
      </button>
      {error && <p className="mt-2 text-xs text-tint-e0a0a0">{error}</p>}
      {restoring === 'here' && <p className="mt-2 text-xs text-shade-dd">{t('Going back to that backup. YT Feed restarts by itself…')}</p>}
      {restoring === 'later' && <p className="mt-2 text-xs text-shade-dd">{t('Ready. Restart the YT Feed server to go back to that backup.')}</p>}

      {backups?.length === 0 && <p className="mt-4 text-xs text-shade-99">{t('No backups yet. The first is made a few minutes after the app starts.')}</p>}
      {!!backups?.length && (
        <ul className="mt-4 divide-y divide-shade-22 overflow-hidden rounded-xl border border-shade-2a">
          {backups.map((b) => (
            <li key={b.name} className="px-4 py-3">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-white">{when(b.made_at)}</div>
                  <div className="text-xs text-shade-99">{why(b.reason)} · {megabytes(b.size)}</div>
                </div>
                {asking !== b.name && (
                  <button className={quiet} disabled={restoring !== null} onClick={() => setAsking(b.name)}>{t('Restore…')}</button>
                )}
              </div>
              {asking === b.name && (
                <div className="mt-2">
                  <p className="text-xs leading-relaxed text-shade-dd">
                    {t('Your library goes back to how it was then, and anything deleted since returns. What you have now is saved as a backup first. If you use sync, your other Macs follow.')}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button
                      onClick={() => void restore(b.name)}
                      className="cursor-pointer rounded-full bg-white px-4 py-1 text-xs font-medium text-black"
                    >
                      {t('Restore this backup')}
                    </button>
                    <button className={quiet} onClick={() => setAsking(null)}>{t('Cancel')}</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
