/** The speed badge shows what a key just set, before the player reports it. */
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SpeedBadge from '../components/SpeedBadge'
import { announce } from '../lib/speedKeys'

vi.mock('../lib/prefs', () => ({ savePref: (k: string, v: string) => localStorage.setItem(k, v) }))

beforeEach(() => { localStorage.clear(); vi.useFakeTimers() })
afterEach(() => vi.useRealTimers())

describe('SpeedBadge', () => {
  it('shows a speed a key set at once, then what the player says', () => {
    let reported = 1
    render(<SpeedBadge rate={() => reported} chrome={false} />)
    expect(screen.getByTestId('speed-badge').textContent).toBe('1x/10')
    act(() => announce(1.5))  // YouTube's player still says 1
    expect(screen.getByTestId('speed-badge').textContent).toBe('1.5x/10')
    reported = 1.5
    act(() => { vi.advanceTimersByTime(100) })
    expect(screen.getByTestId('speed-badge').textContent).toBe('1.5x/10')
  })

  it('a speed the player never takes gives way to what it does play', () => {
    render(<SpeedBadge rate={() => 2} chrome={false} />)
    act(() => announce(3))
    expect(screen.getByTestId('speed-badge').textContent).toBe('3x/10')
    act(() => { vi.advanceTimersByTime(1400) })
    expect(screen.getByTestId('speed-badge').textContent).toBe('2x/10')
  })

  it('set to Briefly, it shows with the control bar, and for a moment on a speed set elsewhere', () => {
    localStorage.setItem('ytfeed:speed-badge', '0')
    let rate = 1
    const { rerender } = render(<SpeedBadge rate={() => rate} chrome={false} />)
    expect(screen.queryByTestId('speed-badge')).toBeNull()
    // The bar comes up (paused, or the pointer on the video), and stays.
    rerender(<SpeedBadge rate={() => rate} chrome />)
    expect(screen.getByTestId('speed-badge').textContent).toBe('1x/10')
    act(() => { vi.advanceTimersByTime(5000) })
    expect(screen.getByTestId('speed-badge')).toBeInTheDocument()
    rerender(<SpeedBadge rate={() => rate} chrome={false} />)
    expect(screen.queryByTestId('speed-badge')).toBeNull()
    rate = 1.5  // the bar's menu
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.getByTestId('speed-badge').textContent).toBe('1.5x/10')
    act(() => { vi.advanceTimersByTime(1100) })
    expect(screen.queryByTestId('speed-badge')).toBeNull()
  })
})
