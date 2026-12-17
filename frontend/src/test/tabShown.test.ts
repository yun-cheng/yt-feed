/** A tab opened behind another holds its video until it's been on screen. */
import { afterEach, describe, expect, it } from 'vitest'
import { resetTabShown, whenTabShown } from '../lib/tabShown'

const settle = () => new Promise((r) => setTimeout(r, 0))
function setVisibility(v: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
}

afterEach(() => {
  resetTabShown()
  setVisibility('visible')
  delete (window as unknown as { ytfeedApp?: unknown }).ytfeedApp
})

describe('whenTabShown', () => {
  it('is shown at once in a visible browser tab', async () => {
    let done = false
    void whenTabShown().then(() => { done = true })
    await settle()
    expect(done).toBe(true)
  })

  it('waits for a hidden browser tab to be seen', async () => {
    setVisibility('hidden')
    let done = false
    void whenTabShown().then(() => { done = true })
    await settle()
    expect(done).toBe(false)
    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(done).toBe(true)
  })

  it('in the Mac app, waits for the app to say the tab came forward', async () => {
    let say!: () => void
    ;(window as unknown as { ytfeedApp: unknown }).ytfeedApp = { whenShown: () => new Promise<void>((r) => { say = r }) }
    let done = false
    void whenTabShown().then(() => { done = true })
    await settle()
    expect(done).toBe(false)
    say()
    await settle()
    expect(done).toBe(true)
  })

  it('an app from before tabs counts as shown', async () => {
    ;(window as unknown as { ytfeedApp: unknown }).ytfeedApp = { info: async () => ({}) }
    let done = false
    void whenTabShown().then(() => { done = true })
    await settle()
    expect(done).toBe(true)
  })
})
