import { afterEach, describe, expect, it, vi } from 'vitest'
import { maySoundAutoplay } from '../lib/autoplay'

// A stand-in AudioContext that comes up in the given state and, optionally,
// starts running a moment later the way a slower browser might.
function fakeAudioContext(state: AudioContextState, startsLater = false) {
  const closed = vi.fn(() => Promise.resolve())
  class Fake extends EventTarget {
    state: AudioContextState = state
    close = closed
    constructor() {
      super()
      if (startsLater) setTimeout(() => { this.state = 'running'; this.dispatchEvent(new Event('statechange')) }, 10)
    }
  }
  vi.stubGlobal('AudioContext', Fake)
  return closed
}

function activation(hasBeenActive: boolean) {
  Object.defineProperty(navigator, 'userActivation', {
    configurable: true, value: { hasBeenActive, isActive: false },
  })
}

describe('maySoundAutoplay', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete (navigator as { getAutoplayPolicy?: unknown }).getAutoplayPolicy
    delete (navigator as { userActivation?: unknown }).userActivation
  })

  it('says yes after a click on the page', async () => {
    activation(true)
    fakeAudioContext('suspended')
    expect(await maySoundAutoplay()).toBe(true)
  })

  it('asks an AudioContext when nothing was clicked: a reload, a site set to allow sound', async () => {
    activation(false)
    const closed = fakeAudioContext('running')
    expect(await maySoundAutoplay()).toBe(true)
    expect(closed).toHaveBeenCalled()
  })

  it('says no when the browser holds the AudioContext back', async () => {
    activation(false)
    const closed = fakeAudioContext('suspended')
    expect(await maySoundAutoplay()).toBe(false)
    expect(closed).toHaveBeenCalled()
  })

  it('waits a beat for one that starts late', async () => {
    activation(false)
    fakeAudioContext('suspended', true)
    expect(await maySoundAutoplay()).toBe(true)
  })

  it("takes the browser's own answer where it has one", async () => {
    activation(true)
    Object.defineProperty(navigator, 'getAutoplayPolicy', {
      configurable: true, value: () => 'allowed-muted',
    })
    expect(await maySoundAutoplay()).toBe(false)
  })
})
