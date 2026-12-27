import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import { t } from '../lib/i18n'
import { timeAgo } from '../lib/time'

/** What `GET /api/problems` lists (backend/app/problems.py), plus two only the
 *  page can tell: the backend not answering, and this Mac being offline. */
export type Problem = {
  id: 'library' | 'recovered' | 'sync_key' | 'sync' | 'scan_blocked' | 'scan' | 'youtube' | 'backup' | 'subscriptions'
    | 'away' | 'offline'
  /** Epoch seconds. */
  since: number | null
  detail?: string
  /** 'recovered': when the backup it came back from was made. */
  made_at?: number
  /** 'subscriptions': they've never been brought in here. */
  never?: boolean
}

const POLL_MS = 60_000
// While something is expected to change: the backend coming back, or a retry.
const SOON_MS = 2_000
const RETRY_FOR_MS = 90_000

const HOUR = 60 * 60 * 1000
const DISMISSED_KEY = 'ytfeed:dismissed-problems'

/** How long a dismissal lasts. A problem that's still there a day later is
 *  worth saying again; the reminder waits as long as it took to come up; what
 *  already happened is said once. */
function quietFor(id: Problem['id']): number {
  if (id === 'recovered') return Infinity
  if (id === 'subscriptions') return 14 * 24 * HOUR
  return 24 * HOUR
}

const keyOf = (p: Problem) => (p.id === 'recovered' ? `${p.id}:${p.since}` : p.id)

function readDismissed(): Record<string, number> {
  try {
    const d = JSON.parse(localStorage.getItem(DISMISSED_KEY) || '{}')
    return d && typeof d === 'object' ? d : {}
  } catch { return {} }
}

function isDismissed(p: Problem, dismissed: Record<string, number>): boolean {
  const at = dismissed[keyOf(p)]
  return typeof at === 'number' && Date.now() - at < quietFor(p.id)
}

const ago = (s: number | null | undefined) => timeAgo(new Date((s ?? 0) * 1000).toISOString())

type Fix = { label: string; settings?: string; href?: string; post?: string }

function wording(p: Problem): { text: string; fix?: Fix; calm?: boolean } {
  switch (p.id) {
    case 'away':
      return { text: t('Reconnecting to YT Feed…'), calm: true }
    case 'offline':
      return { text: t('You’re offline. Your library still works; new videos and sync wait until you’re back.'), calm: true }
    case 'library':
      return {
        text: t('Your library file is damaged, and can’t be backed up as it is. You can go back to an earlier backup.'),
        fix: { label: t('Open Backups'), settings: 'backups' },
      }
    case 'recovered':
      return { text: t('Your library file was damaged, so it was put back from the backup made {when}.', { when: ago(p.made_at) }) }
    case 'sync_key':
      return {
        text: t('The sync server doesn’t accept this Mac’s sync key, so changes stay on this Mac.'),
        fix: { label: t('Open Sync settings'), settings: 'sync' },
      }
    case 'sync':
      return {
        text: t('Sync stopped working {when}. Your changes are kept on this Mac and go out once it works again.', { when: ago(p.since) }),
        fix: { label: t('Try now'), post: '/api/sync/now' },
      }
    case 'scan_blocked':
      return {
        text: t('YouTube is turning YT Feed away, so new videos aren’t coming in.'),
        fix: { label: t('How to fix it'), settings: 'services' },
      }
    case 'scan':
      return {
        text: t('New videos stopped coming in {when}: YouTube isn’t answering.', { when: ago(p.since) }),
        fix: { label: t('Try now'), post: '/api/refresh' },
      }
    case 'youtube':
      return {
        text: t('Your YouTube sign-in has expired, so view counts and subscriptions aren’t updating.'),
        fix: { label: t('Sign in again'), href: '/api/auth/login' },
      }
    case 'backup':
      return {
        text: t('Your library couldn’t be backed up: {error}', { error: p.detail || '' }),
        fix: { label: t('Back up now'), post: '/api/backups' },
      }
    case 'subscriptions':
      return {
        text: p.never
          ? t('Your YouTube subscriptions haven’t been brought in here yet, so channels you follow on YouTube may be missing.')
          : t('Your YouTube subscriptions were last brought in {when}. Channels you’ve followed since aren’t here yet.', { when: ago(p.since) }),
        fix: { label: t('Bring them in'), settings: 'sync' },
        calm: true,
      }
  }
}

/**
 * One line across the top when something behind the app has stopped working,
 * with the button that mends it. The most serious first; dismissing it shows
 * the next, if there is one.
 */
export default function ProblemNotice({ onOpenSettings }: { onOpenSettings: (section: string) => void }) {
  const [listed, setListed] = useState<Problem[]>([])
  const [away, setAway] = useState(false)
  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const [dismissed, setDismissed] = useState(readDismissed)
  // The problem being retried, until it's gone or the retry has had its time.
  const [trying, setTrying] = useState<Problem['id'] | null>(null)
  const misses = useRef(0)
  const restored = useRef<number | null | undefined>(undefined)

  const check = useCallback(async (fresh = false): Promise<Problem[] | null> => {
    const res = await apiFetch(`/api/problems${fresh ? '?fresh=1' : ''}`, { quiet: true }).catch(() => null)
    if (!res || res.status >= 500) {
      // Twice, so one request lost to a sleeping Mac says nothing.
      if (++misses.current >= 2) setAway(true)
      return null
    }
    misses.current = 0
    setAway(false)
    const d = res.ok ? await res.json().catch(() => null) : null
    if (!d || !Array.isArray(d.problems)) return null
    // A backup went in while this page was open: everything on it is from the
    // library before.
    if (restored.current !== undefined && d.restored !== restored.current) location.reload()
    restored.current = d.restored
    setListed(d.problems)
    setDismissed(readDismissed()) // another tab may have dismissed one
    return d.problems
  }, [])

  // Every minute while the page is being looked at; soon again while something
  // is about to change.
  const soon = away || trying !== null
  useEffect(() => {
    let timer = 0
    let live = true
    const again = async () => {
      // A tab in the background asks once, to know which library it loaded.
      if (!document.hidden || restored.current === undefined) await check()
      if (live) timer = window.setTimeout(again, soon || misses.current ? SOON_MS : POLL_MS)
    }
    timer = window.setTimeout(again, soon ? SOON_MS : 0)
    return () => { live = false; window.clearTimeout(timer) }
  }, [check, soon])

  useEffect(() => {
    const onFocus = () => void check(true) // back from signing in, say
    const onNet = () => setOffline(navigator.onLine === false)
    const onShown = () => { if (!document.hidden) void check() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onShown)
    window.addEventListener('online', onNet)
    window.addEventListener('offline', onNet)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onShown)
      window.removeEventListener('online', onNet)
      window.removeEventListener('offline', onNet)
    }
  }, [check])

  useEffect(() => {
    if (trying === null) return
    if (!listed.some((p) => p.id === trying)) { setTrying(null); return }
    const timer = window.setTimeout(() => setTrying(null), RETRY_FOR_MS)
    return () => window.clearTimeout(timer)
  }, [trying, listed])

  // Offline explains the two that need the network.
  const known = offline ? listed.filter((p) => p.id !== 'sync' && p.id !== 'scan') : listed
  const all: Problem[] = [
    ...(away ? [{ id: 'away', since: null } as Problem] : []),
    ...(offline ? [{ id: 'offline', since: null } as Problem] : []),
    ...known,
  ]
  const problem = all.find((p) => p.id === 'away' || !isDismissed(p, dismissed))
  if (!problem) return null

  const { text, fix, calm } = wording(problem)

  const dismiss = () => {
    const next = { ...readDismissed(), [keyOf(problem)]: Date.now() }
    try { localStorage.setItem(DISMISSED_KEY, JSON.stringify(next)) } catch { /* for this page only, then */ }
    setDismissed(next)
  }

  const retry = async (path: string) => {
    setTrying(problem.id)
    const res = await apiFetch(path, { method: 'POST', quiet: true }).catch(() => null)
    const left = await check()
    // A scan answers at once and works on; the others are done when they answer.
    if (path !== '/api/refresh' || !res?.ok || (left && !left.some((p) => p.id === problem.id))) setTrying(null)
  }

  const button = 'flex-shrink-0 cursor-pointer rounded-full border border-current px-3 py-0.5 text-xs font-medium hover:opacity-80 disabled:cursor-default disabled:opacity-60'
  return (
    <div
      role="status"
      className={`flex flex-shrink-0 items-center gap-3 border-b px-4 py-2 text-sm ${
        calm ? 'border-shade-3f bg-shade-21 text-shade-dd' : 'border-tint-notice-line bg-tint-notice text-tint-notice-text'
      }`}
    >
      {problem.id === 'away' ? (
        <span aria-hidden className="h-3.5 w-3.5 flex-shrink-0 animate-spin rounded-full border-2 border-shade-66 border-t-shade-ee" />
      ) : (
        <svg aria-hidden className="h-4 w-4 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86l-8.48 14.7A2 2 0 003.53 21h16.94a2 2 0 001.72-2.44l-8.48-14.7a2 2 0 00-3.42 0z" />
        </svg>
      )}
      <span className="min-w-0 flex-1" title={problem.detail || undefined}>{text}</span>
      {fix?.post && (
        <button className={button} disabled={trying !== null} onClick={() => void retry(fix.post!)}>
          {trying === problem.id ? t('Trying…') : fix.label}
        </button>
      )}
      {fix?.settings && <button className={button} onClick={() => onOpenSettings(fix.settings!)}>{fix.label}</button>}
      {fix?.href && <a className={button} href={fix.href} target="_blank" rel="noreferrer">{fix.label}</a>}
      {problem.id !== 'away' && (
        <button
          onClick={dismiss}
          title={t('Dismiss')}
          aria-label={t('Dismiss')}
          className="flex-shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 opacity-70 hover:opacity-100"
        >
          ✕
        </button>
      )}
    </div>
  )
}
