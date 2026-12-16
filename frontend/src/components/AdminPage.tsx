import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '../lib/api'
import { t } from '../lib/i18n'
import { useSyncAdmin } from '../lib/syncAdmin'

type Account = {
  id: string
  name: string
  email: string | null
  signed_in: boolean
  rows: number
  ai_allowed: boolean
  ai_cap_usd: number
  ai_spent_usd: number
  ai_requests: number
  is_you: boolean
}

const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * Who may use your sync server and your AI key, for the app's owner on a Mac
 * holding the server's admin key (the sidebar shows this page only then; the
 * backend refuses everyone else).
 *
 * You add a friend's Google email; they enter your server's address in their
 * own app and sign in with Google as that email. Nothing to send but the
 * address. Every call goes through this app's backend, which adds the admin
 * key: the page never holds it.
 */
export default function AdminPage() {
  const admin = useSyncAdmin()
  const [accounts, setAccounts] = useState<Account[] | null>(null)
  const [error, setError] = useState('')
  const [email, setEmail] = useState('')
  const [cap, setCap] = useState('5')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  // The account whose Google email is being typed in, and what's typed.
  const [attaching, setAttaching] = useState<{ id: string; email: string } | null>(null)

  /** One account by id, or with none, the list. */
  const call = useCallback(async (id: string, init?: RequestInit) => {
    const res = await apiFetch(id ? `/api/sync/accounts/${id}` : '/api/sync/accounts', {
      quiet: true,
      ...init,
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      setError(body?.detail || `HTTP ${res.status}`)
      return null
    }
    setError('')
    return body
  }, [])

  useEffect(() => {
    void call('').then((d) => { if (d) setAccounts(d.accounts) })
  }, [call])

  async function change(id: string, patch: Partial<Account>) {
    const d = await call(id, { method: 'PATCH', body: JSON.stringify(patch) })
    if (d) setAccounts(d.accounts)
    return !!d
  }

  async function add() {
    if (busy || !email.trim()) return
    setBusy(true)
    try {
      const limit = Number(cap)
      const d = await call('', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), ai_cap_usd: Number.isFinite(limit) ? limit : 5 }),
      })
      if (d) {
        setAccounts(d.accounts)
        setEmail('')
      }
    } finally {
      setBusy(false)
    }
  }

  async function remove(a: Account) {
    if (!window.confirm(t('Remove {name}? Their account and everything they synced are deleted from the sync server, and their Macs are signed out. What’s on their Macs stays.', { name: a.email || a.name || a.id }))) return
    const d = await call(a.id, { method: 'DELETE' })
    if (d) setAccounts(d.accounts)
  }

  return (
    <div className="px-6 py-4 max-w-2xl">
      <h2 className="text-xl font-bold text-white mb-2">{t('Admin')}</h2>
      <p className="mb-6 text-xs leading-relaxed text-shade-99">
        {t('Who may use your sync server. Add a friend’s Google email and they can sign in from their own YT Feed: their data syncs between their Macs, and with Share AI on, the AI features use your OpenRouter key up to the limit you set for each month. What they spend is billed to you.')}
      </p>

      {admin.url && (
        <section className="mb-6 rounded-xl border border-shade-2a bg-shade-16 px-3 py-3">
          <p className="text-xs text-shade-aa">
            {t('Send your friend this address. In their YT Feed they paste it into Settings → Sync → Sync server, then press Sign in with Google.')}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-shade-3f bg-shade-1c px-3 py-2 font-mono text-xs text-shade-dd">
              {admin.url}
            </code>
            <button
              onClick={() => {
                navigator.clipboard.writeText(admin.url)
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              }}
              className="flex-shrink-0 cursor-pointer rounded-full bg-white px-4 py-2 text-xs font-medium text-black"
            >
              {copied ? t('Copied') : t('Copy')}
            </button>
          </div>
        </section>
      )}

      {error && (
        <div className="mb-3 rounded-lg border border-tint-5c2b2b bg-tint-2a1a1a px-3 py-2 text-xs text-tint-e0a0a0">
          {error}
        </div>
      )}

      <form
        className="mb-4 flex flex-wrap items-center gap-2"
        onSubmit={(e) => { e.preventDefault(); void add() }}
      >
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={t('Their Google email')}
          className="min-w-0 flex-1 rounded-lg border border-shade-3f bg-shade-1c px-3 py-1.5 text-sm text-white"
        />
        <label className="flex flex-shrink-0 items-center gap-1.5 text-xs text-shade-99">
          {t('Monthly limit (US$)')}
          <input
            type="number"
            min={0}
            max={1000}
            step={1}
            value={cap}
            onChange={(e) => setCap(e.target.value)}
            className="w-20 rounded-lg border border-shade-3f bg-shade-1c px-2 py-1.5 text-xs text-white"
          />
        </label>
        <button
          type="submit"
          disabled={busy || !email.trim()}
          className="flex-shrink-0 cursor-pointer rounded-full bg-white px-4 py-1.5 text-xs font-medium text-black disabled:opacity-50"
        >
          {t('Share')}
        </button>
      </form>

      {accounts && (
        <div className="flex flex-col divide-y divide-shade-22 rounded-xl border border-shade-2a">
          {accounts.map((a) => (
            <div key={a.id} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:gap-3">
              <div className="min-w-0 flex-1">
                <span className="break-all text-sm text-white">{a.email || a.name || a.id.slice(0, 8)}</span>
                {a.email && a.name && a.name !== a.email && <span className="ml-2 text-xs text-shade-99">{a.name}</span>}
                {a.is_you && <span className="ml-2 text-xs text-shade-99">{t('you')}</span>}
                <p className="text-xs text-shade-99">
                  {a.signed_in ? t('{n} rows synced', { n: a.rows.toLocaleString() }) : t('Hasn’t signed in yet')}
                  {a.ai_allowed && <> · {t('{spent} of {cap} this month', { spent: usd(a.ai_spent_usd), cap: usd(a.ai_cap_usd) })}</>}
                </p>
                {/* An account made with a key has no email: attaching one lets
                    Google sign in to it, on a new Mac say, with its data. */}
                {!a.email && (attaching?.id === a.id ? (
                  <form
                    className="mt-1.5 flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void change(a.id, { email: attaching.email.trim() }).then((ok) => { if (ok) setAttaching(null) })
                    }}
                  >
                    <input
                      type="email"
                      autoFocus
                      value={attaching.email}
                      onChange={(e) => setAttaching({ id: a.id, email: e.target.value })}
                      placeholder={t('Google email')}
                      className="min-w-0 flex-1 rounded-lg border border-shade-3f bg-shade-1c px-2 py-1 text-xs text-white"
                    />
                    <button type="submit" disabled={!attaching.email.trim()} className="cursor-pointer rounded-full bg-white px-3 py-1 text-xs font-medium text-black disabled:opacity-50">
                      {t('Save')}
                    </button>
                    <button type="button" onClick={() => setAttaching(null)} className="cursor-pointer text-xs text-shade-99 hover:text-white">
                      {t('Cancel')}
                    </button>
                  </form>
                ) : (
                  <button
                    onClick={() => setAttaching({ id: a.id, email: '' })}
                    className="mt-0.5 cursor-pointer text-xs text-shade-aa underline hover:text-white"
                  >
                    {t('Add Google email')}
                  </button>
                ))}
              </div>
              <label className="flex flex-shrink-0 cursor-pointer items-center gap-1.5 text-xs text-shade-dd">
                <input
                  type="checkbox"
                  checked={a.ai_allowed}
                  onChange={(e) => void change(a.id, { ai_allowed: e.target.checked })}
                />
                {t('Share AI')}
              </label>
              <label className="flex flex-shrink-0 items-center gap-1.5 text-xs text-shade-99">
                {t('Monthly limit (US$)')}
                <input
                  type="number"
                  min={0}
                  max={1000}
                  step={1}
                  defaultValue={a.ai_cap_usd}
                  key={`${a.id}:${a.ai_cap_usd}`}
                  disabled={!a.ai_allowed}
                  onBlur={(e) => {
                    const next = Number(e.target.value)
                    if (Number.isFinite(next) && next !== a.ai_cap_usd) void change(a.id, { ai_cap_usd: next })
                  }}
                  className="w-20 rounded-lg border border-shade-3f bg-shade-1c px-2 py-1 text-xs text-white disabled:opacity-50"
                />
              </label>
              {!a.is_you && <button
                onClick={() => void remove(a)}
                className="flex-shrink-0 cursor-pointer self-start rounded-full border border-shade-3f px-3 py-1 text-xs text-tint-e0a0a0 hover:border-tint-5c2b2b sm:self-auto"
              >
                {t('Remove')}
              </button>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
