import { useEffect, useState } from 'react'
import { desktopApp, type UpdateState } from '../lib/desktopApp'
import { t } from '../lib/i18n'

/**
 * Which YT Feed this is, and its updates, at the foot of Settings. Only in the
 * Mac app: in a browser there is no app to update.
 */
export default function AppVersion() {
  const app = desktopApp()
  const [version, setVersion] = useState<string | null>(null)
  // null: this copy doesn't update itself (run from the repository).
  const [state, setState] = useState<UpdateState | null>(null)
  // A check you asked for that found nothing says so; the background ones don't.
  const [asked, setAsked] = useState(false)

  useEffect(() => {
    if (!app) return
    let live = true
    app.info().then((i) => { if (live) { setVersion(i.version); setState(i.updates) } }).catch(() => {})
    const off = app.onUpdateState((s) => { if (live) setState(s) })
    return () => { live = false; off() }
  }, [app])

  if (!app || !version) return null

  const check = async () => {
    setAsked(true)
    const s = await app.checkForUpdates().catch(() => null)
    if (s) setState(s)
  }

  let line: string | null = null
  let action: { label: string; run: () => void; disabled?: boolean } | null = null
  if (state) {
    switch (state.phase) {
      case 'checking':
        line = t('Checking for updates…')
        action = { label: t('Check for Updates'), run: () => {}, disabled: true }
        break
      case 'downloading':
        line = t('Downloading {name}…', { name: state.name })
        break
      case 'ready':
        line = t('{name} is ready. It installs when you quit.', { name: state.name })
        action = { label: t('Restart to Update'), run: () => void app.restartToUpdate() }
        break
      case 'available':
        line = t('{name} is out. This copy can’t update itself where it is: download it and drag it to Applications.', { name: state.name })
        action = { label: t('Download'), run: () => void app.openDownloadPage() }
        break
      case 'error':
        line = t('Couldn’t check for updates: {error}', { error: state.error })
        action = { label: t('Try Again'), run: () => void check() }
        break
      default:
        line = asked ? t('YT Feed is up to date.') : null
        action = { label: t('Check for Updates'), run: () => void check() }
    }
  }

  return (
    <div className="mt-6 flex flex-col gap-2 px-1 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1">
        <div className="text-sm text-white">{t('YT Feed {version}', { version })}</div>
        {line && <div className="mt-0.5 text-xs leading-relaxed text-shade-99">{line}</div>}
      </div>
      {action && (
        <button
          onClick={action.run}
          disabled={action.disabled}
          className="flex-shrink-0 cursor-pointer rounded-full bg-white px-4 py-1.5 text-xs font-medium text-black disabled:cursor-default disabled:opacity-50"
        >
          {action.label}
        </button>
      )}
    </div>
  )
}
