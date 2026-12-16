import { useEffect, useState } from 'react'
import { apiFetch } from './api'

/** Settings dispatches this after every save, so whatever reads a setting
 *  outside the page (the sidebar's Admin entry) can look again. */
export const SETTINGS_SAVED = 'ytfeed:settings-saved'

export type AdminState = { enabled: boolean; url: string }

/**
 * Whether this app manages a sync server: its admin key is set and you're
 * the app's owner. The sidebar shows Admin only then.
 */
export function useSyncAdmin(): AdminState {
  const [state, setState] = useState<AdminState>({ enabled: false, url: '' })
  useEffect(() => {
    let live = true
    const load = () => {
      apiFetch('/api/sync/admin', { quiet: true })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (live && d) setState({ enabled: !!d.enabled, url: d.url || '' }) })
        .catch(() => {})
    }
    load()
    window.addEventListener(SETTINGS_SAVED, load)
    return () => { live = false; window.removeEventListener(SETTINGS_SAVED, load) }
  }, [])
  return state
}
