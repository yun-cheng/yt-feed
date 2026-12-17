/**
 * The browser tab's title: what you're looking at, then the app's name, the way
 * YouTube does it ("Video title - YouTube"). A tab strip full of "My Feed"
 * can't tell one tab from another.
 *
 * Several things know a name at once. App knows the page ("History"). A
 * channel or playlist page knows which one, once it has loaded. The watch
 * overlay knows the video, and it opens over a page that stays mounted
 * underneath. So each one claims the title at a rank, and the highest rank
 * wins. Closing the overlay hands the title back to the page under it. A name
 * still loading (null or empty) claims nothing, so the rank below shows
 * meanwhile.
 *
 * A claim can bring the tab's icon too: a video or a channel shows the
 * channel's avatar, as a tab on YouTube does, and the rest the app's own.
 */
import { useEffect } from 'react'
import { t } from './i18n'

/** Higher wins: a page's name, then which one of it, then a video over it. */
export const TITLE_RANK = { page: 0, item: 1, video: 2 } as const

type Claim = { rank: number; title: string; icon?: string }
const claims = new Set<Claim>()

function apply() {
  let top: Claim | null = null
  // A later claim at the same rank wins: it's the one that just arrived.
  for (const c of claims) if (!top || c.rank >= top.rank) top = c
  const app = t('My Feed')
  document.title = top ? `${top.title} - ${app}` : app
  setIcon(top?.icon)
}

let appIcon: string | null = null

function setIcon(icon: string | undefined) {
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!link) {
    link = document.createElement('link')
    link.rel = 'icon'
    document.head.append(link)
  }
  if (appIcon === null) appIcon = link.getAttribute('href') ?? '/favicon.svg'
  const href = icon || appIcon
  if (link.getAttribute('href') === href) return
  link.setAttribute('href', href)
  // The app's own is an SVG; an avatar is whatever YouTube serves.
  if (icon) link.removeAttribute('type')
  else link.type = 'image/svg+xml'
}

export function useDocumentTitle(title: string | null | undefined, rank: number, icon?: string | null) {
  useEffect(() => {
    const name = title?.trim()
    if (!name) return
    const claim: Claim = { rank, title: name, icon: icon?.trim() || undefined }
    claims.add(claim)
    apply()
    return () => { claims.delete(claim); apply() }
  }, [title, rank, icon])
}
