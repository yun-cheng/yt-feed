/**
 * Shared preview volume. There is deliberately no global MUTE here — previews
 * always start muted and unmuting is per-video — so these cover volume and
 * whether it's balanced.
 */
import { render, screen, act } from '@testing-library/react'
import { describe, it, expect, beforeEach, vi } from 'vitest'

const KEY = 'yt-feed-audio-v1'

/** The store reads localStorage once at import, so each case needs a fresh one. */
async function load() {
  vi.resetModules()
  return import('../hooks/audioStore')
}

function Harness({ useVolume }: { useVolume: () => number }) {
  return <div data-testid="vol">{useVolume()}</div>
}

beforeEach(() => { localStorage.clear() })

describe('audioStore', () => {
  it('starts at half volume when nothing is stored', async () => {
    const { useVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    expect(screen.getByTestId('vol')).toHaveTextContent('50')
  })

  it('restores the stored volume', async () => {
    localStorage.setItem(KEY, JSON.stringify({ volume: 40 }))
    const { useVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    expect(screen.getByTestId('vol')).toHaveTextContent('40')
  })

  it('persists a change', async () => {
    const { setAudioVolume } = await load()
    act(() => { setAudioVolume(55) })
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ volume: 55, balance: 'video' })
  })

  it('updates every subscriber, which is the point of sharing it', async () => {
    const { useVolume, setAudioVolume } = await load()
    render(<><Harness useVolume={useVolume} /><Harness useVolume={useVolume} /></>)
    act(() => { setAudioVolume(30) })
    for (const el of screen.getAllByTestId('vol')) expect(el).toHaveTextContent('30')
  })

  it('clamps to 0–100', async () => {
    const { useVolume, setAudioVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    act(() => { setAudioVolume(500) })
    expect(screen.getByTestId('vol')).toHaveTextContent('100')
    act(() => { setAudioVolume(-20) })
    expect(screen.getByTestId('vol')).toHaveTextContent('0')
  })

  it('snaps to the nearest step of 5', async () => {
    // Nothing that moves the volume — a drag, the arrow keys, the embed's own
    // control read back — should be able to leave it on 48.
    const { useVolume, setAudioVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    act(() => { setAudioVolume(48) })
    expect(screen.getByTestId('vol')).toHaveTextContent('50')
    act(() => { setAudioVolume(42.6) })
    expect(screen.getByTestId('vol')).toHaveTextContent('45')
    act(() => { setAudioVolume(2) })
    expect(screen.getByTestId('vol')).toHaveTextContent('0')
  })

  it('snaps a stored value that is off the step', async () => {
    // Whatever earlier versions persisted comes back on the grid.
    localStorage.setItem(KEY, JSON.stringify({ volume: 43 }))
    const { useVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    expect(screen.getByTestId('vol')).toHaveTextContent('45')
  })

  it('ignores a set that changes nothing', async () => {
    const { setAudioVolume } = await load()
    act(() => { setAudioVolume(50) })
    localStorage.removeItem(KEY)
    act(() => { setAudioVolume(50) })  // same value — no write
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('clamps a stored value that is out of range', async () => {
    localStorage.setItem(KEY, JSON.stringify({ volume: 900 }))
    const { useVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    expect(screen.getByTestId('vol')).toHaveTextContent('100')
  })

  it.each(['not json', '{}', '{"volume":"loud"}', 'null'])(
    'falls back to half volume on malformed storage (%s)',
    async (raw) => {
      localStorage.setItem(KEY, raw)
      const { useVolume } = await load()
      render(<Harness useVolume={useVolume} />)
      expect(screen.getByTestId('vol')).toHaveTextContent('50')
    },
  )

  it('follows a change made in another tab', async () => {
    const { useVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    localStorage.setItem(KEY, JSON.stringify({ volume: 25 }))
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    })
    expect(screen.getByTestId('vol')).toHaveTextContent('25')
  })

  it('ignores storage events for other keys', async () => {
    const { useVolume } = await load()
    render(<Harness useVolume={useVolume} />)
    localStorage.setItem(KEY, JSON.stringify({ volume: 25 }))
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'something-else' }))
    })
    expect(screen.getByTestId('vol')).toHaveTextContent('50')
  })

  it('balances whole videos until you choose otherwise, and remembers what you chose', async () => {
    const Shown = ({ use }: { use: () => string }) => <div data-testid="balance">{use()}</div>
    // Saved before there was a choice of ways, and by something newer than this.
    for (const saved of [{ volume: 40 }, { volume: 40, balanced: true }, { volume: 40, balance: 'other' }]) {
      localStorage.setItem(KEY, JSON.stringify(saved))
      const { useBalance } = await load()
      const { unmount } = render(<Shown use={useBalance} />)
      expect(screen.getByTestId('balance')).toHaveTextContent('video')
      unmount()
    }
    for (const mode of ['voices', 'off'] as const) {
      const { setBalance } = await load()
      setBalance(mode)
      const { useBalance } = await load()
      const { unmount } = render(<Shown use={useBalance} />)
      expect(screen.getByTestId('balance')).toHaveTextContent(mode)
      unmount()
    }
  })
})
