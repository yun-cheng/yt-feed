// Whether this page may start a video WITH sound, asked of the browser rather
// than guessed.
//
// A click on the page isn't the only thing Chrome accepts. It also lets sound
// through after a reload of a page you'd clicked on, and always on a site you've
// set to "Sound: Allow" in its site settings, which is what makes a page opened
// from YouTube, or by a fresh tab, play with sound. `navigator.userActivation`
// sees none of that; it only knows about clicks on this document.
//
// An AudioContext is held to the same rule for the same page, and says what it
// was given: it comes up "running" where sound may start, "suspended" where it
// may not. The flags behind it (the site setting, the reload, high media
// engagement) are the page's, so what holds here holds in the YouTube embed
// too, which is allowed autoplay by the page.

type AutoplayPolicyNavigator = Navigator & {
  getAutoplayPolicy?: (type: 'mediaelement' | 'audiocontext') => string
}

/** How long to wait for an AudioContext that hasn't said yet. Chrome answers at
 *  once; the wait is for a browser that starts it a beat later. */
const SETTLE_MS = 150

export async function maySoundAutoplay(): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false
  // The one direct answer, where the browser has it (Firefox).
  const nav = navigator as AutoplayPolicyNavigator
  if (typeof nav.getAutoplayPolicy === 'function') {
    try { return nav.getAutoplayPolicy('mediaelement') === 'allowed' } catch { /* ask below */ }
  }
  if (navigator.userActivation?.hasBeenActive) return true
  const Ctx = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctx) return false
  let ctx: AudioContext
  try { ctx = new Ctx() } catch { return false }
  try {
    if (ctx.state === 'running') return true
    // Created suspended: either refused, or a browser that starts it a beat
    // later. A refused one never changes, so this only ever costs SETTLE_MS.
    return await new Promise<boolean>((resolve) => {
      const done = () => resolve(ctx.state === 'running')
      ctx.addEventListener('statechange', done, { once: true })
      window.setTimeout(done, SETTLE_MS)
    })
  } finally {
    void ctx.close().catch(() => { /* already closed */ })
  }
}
