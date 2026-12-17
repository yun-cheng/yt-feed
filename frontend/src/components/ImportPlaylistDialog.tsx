import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '../lib/api'
import { t } from '../lib/i18n'
import ConnectYouTube from './ConnectYouTube'

export type YouTubePlaylist = {
  youtube_id: string
  title: string
  description: string
  thumbnail_url: string
  item_count: number
  // The local playlist this one has already been brought into, if any. What
  // turns a second click into a re-sync rather than a duplicate.
  linked_id: number | null
  // Only on a looked-up playlist: who owns it. The list below is all yours, so
  // there'd be nothing to say.
  channel_name?: string
}

type Props = {
  onClose: () => void
  // Fired after anything lands, so the page behind can reload its list.
  onImported: (playlistId: number) => void
}

/**
 * Bring a YouTube playlist over.
 *
 * Lists what the connected YouTube account created, and copies one here on
 * click. Deliberately not a mirror: the copy keeps a link back, a re-sync pulls
 * anything new, and nothing here ever deletes from the copy — so clicking again
 * is always safe.
 *
 * The list below is what this account CREATED — YouTube offers no way to
 * enumerate the playlists you saved from other people. So there's a paste box
 * above it: any public playlist can be read by id, it just can't be listed. What
 * neither reaches is a *private* playlist of someone else's, or Watch Later and
 * Liked Videos, which YouTube stopped serving over the API in 2016 — the
 * extension reads those off the page, so the footer points at it.
 */
export default function ImportPlaylistDialog({ onClose, onImported }: Props) {
  const [lists, setLists] = useState<YouTubePlaylist[] | null>(null)
  const [error, setError] = useState('')
  // Which row is mid-flight, so only its own button spins.
  const [busy, setBusy] = useState('')
  // The paste box: what's typed, and what looking it up found.
  const [ref, setRef] = useState('')
  const [found, setFound] = useState<YouTubePlaylist | null>(null)
  const [looking, setLooking] = useState(false)
  // No YouTube permission here: the list can't be read until there is.
  const [needsYouTube, setNeedsYouTube] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const look = async () => {
    if (!ref.trim() || looking) return
    setLooking(true)
    setError('')
    setFound(null)
    try {
      const res = await apiFetch(`/api/playlists/youtube/lookup?ref=${encodeURIComponent(ref.trim())}`)
      const body = await res.json().catch(() => ({}))
      if (!res.ok) { setError(body.detail || t('Could not look that up.')); return }
      setFound(body)
    } catch {
      setError(t('Could not reach the app.'))
    } finally {
      setLooking(false)
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const alive = useRef(true)
  const loadLists = useCallback(async () => {
    setLists(null)
    setNeedsYouTube(false)
    try {
      const res = await apiFetch('/api/playlists/youtube', { quiet: true })
      if (!alive.current) return
      if (res.status === 409) { setNeedsYouTube(true); setLists([]); return }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        setError(body.detail || t('Could not reach YouTube.'))
        setLists([])
        return
      }
      setLists(await res.json())
    } catch {
      if (alive.current) { setError(t('Could not reach the app.')); setLists([]) }
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void loadLists()
    return () => { alive.current = false }
  }, [loadLists])

  const bring = async (p: YouTubePlaylist) => {
    if (busy) return
    setBusy(p.youtube_id)
    setError('')
    try {
      const res = await apiFetch('/api/playlists/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ youtube_id: p.youtube_id, name: p.title }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) { setError(body.detail || t('Import failed.')); return }
      // Reflect the new link in place — you may want to import several, and a
      // dialog that closed after each would make that four round trips.
      setLists((cur) => cur?.map((row) =>
        row.youtube_id === p.youtube_id ? { ...row, linked_id: body.id } : row
      ) ?? cur)
      setFound((cur) =>
        cur && cur.youtube_id === p.youtube_id ? { ...cur, linked_id: body.id } : cur
      )
      onImported(body.id)
    } catch {
      setError(t('Could not reach the app.'))
    } finally {
      setBusy('')
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-scrim/60 p-4 pt-20"
      onClick={onClose}
    >
      <div
        className="flex max-h-[70vh] w-full max-w-lg flex-col rounded-xl bg-shade-21 p-5 shadow-2xl ring-1 ring-white/10"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-medium text-white">{t('Import from YouTube')}</h2>
        <p className="mt-1 text-xs text-shade-99">
          {t('Copies a playlist here and remembers where it came from. Re-syncing only ever adds — nothing you keep here is removed.')}
        </p>

        <div className="mt-3 flex gap-2">
          <input
            ref={inputRef}
            value={ref}
            onChange={(e) => { setRef(e.target.value); setFound(null); setError('') }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); look() } }}
            placeholder={t('Paste any playlist link — including someone else\'s')}
            className="min-w-0 flex-1 rounded-lg bg-shade-12 px-3 py-2 text-sm text-white placeholder-shade-55 outline-none ring-1 ring-shade-30 focus:ring-tint-3ea6ff"
          />
          <button
            onClick={look}
            disabled={!ref.trim() || looking}
            className="flex-shrink-0 rounded-full bg-shade-27 px-4 py-1.5 text-sm text-white transition-colors hover:bg-shade-3a disabled:opacity-40"
          >
            {looking ? '…' : t('Look up')}
          </button>
        </div>

        {error && <p className="mt-3 text-xs text-red-400">{error}</p>}

        {found && (
          <div className="mt-3 flex items-center gap-3 rounded-lg bg-shade-18 p-2 ring-1 ring-tint-3ea6ff/40">
            <div className="h-11 w-20 flex-shrink-0 overflow-hidden rounded bg-shade-27">
              {found.thumbnail_url && (
                <img src={found.thumbnail_url} alt="" className="h-full w-full object-cover" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="truncate text-sm text-white">{found.title}</h3>
              <p className="truncate text-xs text-shade-99">
                {found.item_count} {found.item_count === 1 ? 'video' : 'videos'}
                {found.channel_name ? ` · ${found.channel_name}` : ''}
              </p>
            </div>
            <button
              onClick={() => bring(found)}
              disabled={!!busy}
              className={
                found.linked_id
                  ? 'flex-shrink-0 rounded-full bg-shade-27 px-3 py-1.5 text-xs text-white transition-colors hover:bg-shade-3a disabled:opacity-40'
                  : 'flex-shrink-0 rounded-full bg-white px-3 py-1.5 text-xs font-medium text-black transition-colors hover:bg-shade-dd disabled:opacity-40'
              }
            >
              {busy === found.youtube_id ? '…' : found.linked_id ? t('Re-sync') : t('Import')}
            </button>
          </div>
        )}

        <p className="mt-4 text-xs font-medium text-shade-99">{t('Playlists you made')}</p>

        <div className="-mx-1 mt-2 min-h-0 flex-1 overflow-y-auto px-1">
          {lists === null ? (
            <p className="py-6 text-center text-xs text-shade-99">{t('Asking YouTube…')}</p>
          ) : needsYouTube ? (
            <div className="py-4 text-xs text-shade-99">
              <p>{t('Connect YouTube to list the playlists you made.')}</p>
              <ConnectYouTube compact onConnected={() => void loadLists()} />
            </div>
          ) : lists.length === 0 ? (
            !error && <p className="py-6 text-center text-xs text-shade-99">{t('No playlists on that account.')}</p>
          ) : (
            <ul className="space-y-2">
              {lists.map((p) => (
                <li key={p.youtube_id} className="flex items-center gap-3 rounded-lg bg-shade-18 p-2 ring-1 ring-shade-30">
                  <div className="h-11 w-20 flex-shrink-0 overflow-hidden rounded bg-shade-27">
                    {p.thumbnail_url && (
                      <img src={p.thumbnail_url} alt="" className="h-full w-full object-cover" loading="lazy" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-sm text-white">{p.title}</h3>
                    <p className="text-xs text-shade-99">
                      {p.item_count} {p.item_count === 1 ? 'video' : 'videos'}
                    </p>
                  </div>
                  <button
                    onClick={() => bring(p)}
                    disabled={!!busy}
                    className={
                      p.linked_id
                        ? 'flex-shrink-0 rounded-full bg-shade-27 px-3 py-1.5 text-xs text-white transition-colors hover:bg-shade-3a disabled:opacity-40'
                        : 'flex-shrink-0 rounded-full bg-white px-3 py-1.5 text-xs font-medium text-black transition-colors hover:bg-shade-dd disabled:opacity-40'
                    }
                  >
                    {busy === p.youtube_id ? '…' : p.linked_id ? t('Re-sync') : t('Import')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <p className="mt-4 border-t border-shade-30 pt-3 text-xs leading-relaxed text-shade-99">
          {t('Only playlists you made can be listed — paste a link for anyone else\'s. Watch Later, Liked Videos and other people\'s private playlists can\'t be read this way at all; open one on youtube.com and use the extension\'s “Import to YT Feed” button, which reads the page as you.')}
        </p>

        <div className="mt-3 flex justify-end">
          <button
            onClick={onClose}
            className="rounded-full px-4 py-1.5 text-sm text-shade-aa transition-colors hover:bg-white/10 hover:text-white"
          >
            {t('Done')}
          </button>
        </div>
      </div>
    </div>
  )
}
