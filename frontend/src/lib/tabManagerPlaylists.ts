/**
 * Which playlists are pinned as Netflix-style rows inside the Tab Manager.
 * Stored in localStorage and mirrored to `/api/prefs` via `savePref` so it
 * stays in sync between the main window, the Tab Manager view, and across Macs.
 */
import { savePref } from './prefs'

const KEY = 'ytfeed:tab-manager-playlists' as const
export const TAB_MANAGER_PLAYLISTS_CHANGED = 'tab-manager-playlists-changed'

export function loadTabManagerPlaylists(): number[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]')
    if (!Array.isArray(raw)) return []
    const seen = new Set<number>()
    const out: number[] = []
    for (const v of raw) {
      const n = Number(v)
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n)
        out.push(n)
      }
    }
    return out
  } catch {
    return []
  }
}

export function saveTabManagerPlaylists(ids: number[]): number[] {
  const unique = Array.from(new Set(ids.filter((n) => Number.isInteger(n) && n > 0)))
  savePref(KEY, JSON.stringify(unique))
  window.dispatchEvent(new Event(TAB_MANAGER_PLAYLISTS_CHANGED))
  return unique
}

export function toggleTabManagerPlaylist(id: number): number[] {
  const cur = loadTabManagerPlaylists()
  const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
  return saveTabManagerPlaylists(next)
}

export function removeTabManagerPlaylist(id: number): number[] {
  const cur = loadTabManagerPlaylists()
  if (!cur.includes(id)) return cur
  return saveTabManagerPlaylists(cur.filter((x) => x !== id))
}
