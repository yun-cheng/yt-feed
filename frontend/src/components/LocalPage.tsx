import { useState } from 'react'
import { apiFetch } from '../lib/api'
import type { LocalFolder } from '../lib/local'
import { t, tn } from '../lib/i18n'
import { desktopApp } from '../lib/desktopApp'

type Props = {
  folders: LocalFolder[]
  onOpen: (folderId: number) => void
  onAdd: (path: string) => Promise<string | null>  // resolves to an error message, or null
  onRemove: (folderId: number) => void
}

/** The list of local folders, and the box for adding one.
 *
 * The path is typed rather than picked: the folder is read by the BACKEND, which
 * may not even be on this machine, so a browser file picker would hand us a
 * sandboxed handle the server can't open. What the server needs is a path in its
 * own filesystem, and that's what this asks for.
 */
export default function LocalPage({ folders, onOpen, onAdd, onRemove }: Props) {
  const [path, setPath] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState('')

  const add = async (folder: string) => {
    if (!folder || adding) return
    setAdding(true)
    setError('')
    const err = await onAdd(folder)
    setAdding(false)
    if (err) setError(err)
    else setPath('')
  }
  const submit = () => add(path.trim())

  // The Mac app is on the machine that reads the folder, so there the system's
  // own picker can name it.
  const chooseFolder = desktopApp()?.chooseFolder

  return (
    <div className="px-6 py-4">
      <div className="max-w-[900px]">
        <div className="mb-6">
          <h2 className="text-lg font-semibold text-white">{t('Local folders')}</h2>
          <p className="mt-1 text-sm text-shade-99">
            {t('Add a folder of videos on the computer YT Feed runs on, and they show up here as a feed. YT Feed only reads the files: taking a folder off this list leaves them as they are.')}
          </p>
        </div>

        <div className="mb-8 flex flex-col gap-2 sm:flex-row">
          <input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submit() }}
            placeholder="/Users/you/Movies/lessons"
            spellCheck={false}
            className="flex-1 rounded-lg border border-shade-30 bg-shade-12 px-3 py-2 text-sm text-white placeholder:text-shade-88 focus:border-tint-3ea6ff focus:outline-none"
          />
          <button
            onClick={submit}
            disabled={adding || !path.trim()}
            className="rounded-lg bg-white px-4 py-2 text-sm font-medium text-black transition-opacity hover:opacity-80 disabled:opacity-40"
          >
            {adding ? t('Scanning…') : t('Add folder')}
          </button>
          {chooseFolder && (
            <button
              onClick={() => void chooseFolder().then((folder) => { if (folder) { setPath(folder); void add(folder) } })}
              disabled={adding}
              className="rounded-lg bg-shade-27 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-shade-3a disabled:opacity-40"
            >
              {t('Choose a folder…')}
            </button>
          )}
        </div>
        {error && <p className="-mt-6 mb-8 text-sm text-red-400">{error}</p>}

        {folders.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 py-16 text-shade-aa">
            <svg className="h-12 w-12 text-shade-99" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
            </svg>
            <p className="text-sm">{t('No local folders yet.')}</p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {folders.map((f) => (
              <div
                key={f.id}
                onClick={() => onOpen(f.id)}
                className="group flex cursor-pointer items-center gap-4 rounded-xl border border-shade-27 bg-shade-12 px-4 py-3 transition-colors hover:bg-shade-1c"
              >
                <svg className="h-8 w-8 flex-shrink-0 text-tint-3ea6ff" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
                </svg>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium text-white">{f.name}</span>
                    {!f.available && (
                      <span className="flex-shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-300">
                        {t('unavailable')}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-xs text-shade-99" title={f.path}>{f.path}</div>
                </div>
                <span className="flex-shrink-0 text-sm text-shade-aa">
                  {tn(f.video_count, '{n} video', '{n} videos')}
                </span>
                <button
                  onClick={(e) => { e.stopPropagation(); onRemove(f.id) }}
                  title={t('Remove this folder from the app (the files stay)')}
                  className="flex-shrink-0 rounded p-1.5 text-shade-99 hoverable:opacity-0 transition-all hover:bg-shade-27 hover:text-white hoverable:group-hover:opacity-100"
                >
                  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** Add a folder by path. Returns an error message, or null on success. */
export async function addLocalFolder(path: string): Promise<string | null> {
  try {
    const res = await apiFetch('/api/local/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
      // The path is user-typed, so a rejection is expected input, not a fault —
      // it's reported inline under the box instead of as a toast.
      quiet: true,
    })
    if (res.ok) return null
    const data = await res.json().catch(() => null)
    return data?.detail || t('Could not add that folder ({status})', { status: res.status })
  } catch {
    return t('Could not reach the backend')
  }
}
