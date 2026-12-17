/**
 * Whether this page's tab has been on screen yet. A tab opened behind the one
 * you're in (⌘-click on a video) loads at once, title and all, but its video
 * waits for you to come to it: two videos playing over each other, one of them
 * unseen, is no use to anyone.
 *
 * In the Mac app the app says (macOS's own tabs don't tell the page it's
 * behind another); in a browser, the page's visibility does. Once shown, a
 * tab stays shown: going to another tab later pauses nothing.
 */
import { useEffect, useState } from 'react'
import { desktopApp } from './desktopApp'

let shown = false
let ready: Promise<void> | null = null

/** Resolves once the tab has been on screen. */
export function whenTabShown(): Promise<void> {
  if (!ready) {
    const app = desktopApp()
    const fromApp = app?.whenShown ? app.whenShown().catch(() => undefined) : Promise.resolve()
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const on = () => {
            if (document.visibilityState === 'hidden') return
            document.removeEventListener('visibilitychange', on)
            resolve()
          }
          document.addEventListener('visibilitychange', on)
        })
    ready = Promise.all([fromApp, visible]).then(() => { shown = true })
  }
  return ready
}

/** The same, for a component: false until the tab has been on screen. */
export function useTabShown(): boolean {
  const [now, setNow] = useState(shown)
  useEffect(() => {
    if (now) return
    let live = true
    void whenTabShown().then(() => { if (live) setNow(true) })
    return () => { live = false }
  }, [now])
  return now
}

/** For tests: forget what was found. */
export function resetTabShown() {
  shown = false
  ready = null
}
