/**
 * The local player: the <video>-to-PlayerApi adapter, and our own control bar.
 *
 * The bar drives either source — a file we play ourselves, or the YouTube embed
 * with its controls off — so most of these run against both.
 */
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRef } from 'react'
import LocalControls, {
  UNIFIED_MAX, audioToUnified, localPlayer, playerIsLive, previewLeft,
  unifiedToAudio, volumeDisplayPercent,
} from '../components/LocalControls'
import { setAudioVolume, setBalancedVolume } from '../hooks/audioStore'
import { DEFAULT_SPEEDS, setSpeedDefaults } from '../lib/playbackSpeeds'
import type { PlayerApi } from '../components/LocalControls'
import type { StoryboardInfo } from '../lib/storyboard'
import { setFocusMode } from '../hooks/focusMode'
import { _resetMinQualityCache } from '../hooks/videoQuality'
import { setAudioLangDefault, setAudioMemory, loadChannelAudioLang, resolvedAudioLang } from '../lib/audioLang'

// Two sheets, 5x5 tiles each, over the fakePlayer's 600s — one frame per 12s.
const SB: StoryboardInfo = {
  rows: 5,
  cols: 5,
  frame_width: 160,
  frame_height: 90,
  fragment_urls: ['https://i.ytimg.com/sb/vid/0.jpg', 'https://i.ytimg.com/sb/vid/1.jpg'],
  fragment_duration: 300,
}

// ── localPlayer: the adapter ─────────────────────────────────────────

function videoEl(over: Partial<HTMLVideoElement> = {}): HTMLVideoElement {
  const el = document.createElement('video')
  Object.assign(el, { volume: 1, muted: false, currentTime: 0, ...over })
  // jsdom implements neither, and both are one-liners the adapter delegates to.
  el.play = vi.fn().mockResolvedValue(undefined)
  el.pause = vi.fn()
  return el
}

function withDuration(el: HTMLVideoElement, d: number) {
  Object.defineProperty(el, 'duration', { value: d, configurable: true })
  return el
}

describe('localPlayer', () => {
  it('translates volume from YouTube’s 0–100 to the element’s 0–1', () => {
    const el = videoEl()
    const p = localPlayer(el)
    p.setVolume(50)
    expect(el.volume).toBe(0.5)
    expect(p.getVolume()).toBe(50)
  })

  it('clamps volume to the range the element accepts', () => {
    // Out of range throws on a real <video>, so the adapter has to clamp.
    const el = videoEl()
    const p = localPlayer(el)
    p.setVolume(500)
    expect(el.volume).toBe(1)
    p.setVolume(-10)
    expect(el.volume).toBe(0)
  })

  it('mutes and unmutes', () => {
    const el = videoEl()
    const p = localPlayer(el)
    expect(p.isMuted()).toBe(false)
    p.mute()
    expect(el.muted).toBe(true)
    expect(p.isMuted()).toBe(true)
    p.unMute()
    expect(p.isMuted()).toBe(false)
  })

  it('plays and pauses', () => {
    const el = videoEl()
    const p = localPlayer(el)
    p.playVideo()
    expect(el.play).toHaveBeenCalled()
    p.pauseVideo()
    expect(el.pause).toHaveBeenCalled()
  })

  it('swallows a rejected play, which is just the autoplay policy', async () => {
    const el = videoEl()
    el.play = vi.fn().mockRejectedValue(new DOMException('NotAllowed'))
    expect(() => localPlayer(el).playVideo()).not.toThrow()
    await Promise.resolve()
  })

  it('calls an endless source live — which is what a broadcast is', () => {
    // A file has a length; a stream has `Infinity`, and getDuration flattens
    // that to 0 for callers who need a number. This is where it still means
    // something.
    expect(playerIsLive(localPlayer(withDuration(videoEl(), Infinity)))).toBe(true)
    expect(playerIsLive(localPlayer(withDuration(videoEl(), 600)))).toBe(false)
    expect(playerIsLive(null)).toBe(false)
  })

  it('calls an ended player a recording, whatever its live flag says', () => {
    // A broadcast still on air can't end under you — its edge keeps moving
    // ahead — so ending is the one answer the embed's stale flag can't outvote.
    const p = fakePlayer({ getVideoData: () => ({ isLive: true }) })
    expect(playerIsLive(p)).toBe(true)
    p._state(0)
    expect(playerIsLive(p)).toBe(false)
  })

  it('reports YouTube’s state codes', () => {
    const el = videoEl()
    Object.defineProperty(el, 'paused', { value: true, configurable: true })
    Object.defineProperty(el, 'ended', { value: false, configurable: true })
    expect(localPlayer(el).getPlayerState()).toBe(2)  // paused

    Object.defineProperty(el, 'paused', { value: false, configurable: true })
    expect(localPlayer(el).getPlayerState()).toBe(1)  // playing

    Object.defineProperty(el, 'ended', { value: true, configurable: true })
    expect(localPlayer(el).getPlayerState()).toBe(0)  // ended wins over playing
  })

  it('reports a duration of zero until the metadata lands', () => {
    // A fresh <video> reports NaN, and every caller does arithmetic on this.
    const el = withDuration(videoEl(), NaN)
    expect(localPlayer(el).getDuration()).toBe(0)
    expect(localPlayer(withDuration(videoEl(), Infinity)).getDuration()).toBe(0)
    expect(localPlayer(withDuration(videoEl(), 600)).getDuration()).toBe(600)
  })

  it('seeks', () => {
    const el = videoEl()
    localPlayer(el).seekTo(42, true)
    expect(el.currentTime).toBe(42)
    expect(localPlayer(el).getCurrentTime()).toBe(42)
  })

  it('sets and reads the playback speed', () => {
    const el = videoEl()
    localPlayer(el).setPlaybackRate?.(1.5)
    expect(el.playbackRate).toBe(1.5)
    expect(localPlayer(el).getPlaybackRate?.()).toBe(1.5)
  })
})

// ── Speed ────────────────────────────────────────────────────────────

describe('LocalControls — the speed menu', () => {
  it('shows the speed the player is running at', () => {
    renderOverEmbed({}, { getPlaybackRate: () => 1.5 })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.5\u00d7')
  })

  it('offers every speed, and sets the one picked', () => {
    const setPlaybackRate = vi.fn()
    renderOverEmbed({}, { getPlaybackRate: () => 1, setPlaybackRate })
    fireEvent.click(screen.getByTestId('speed-button'))
    const speeds = within(screen.getByRole('group', { name: 'Speed' }))
    expect(speeds.getAllByRole('menuitemradio')).toHaveLength(DEFAULT_SPEEDS.length)
    fireEvent.click(speeds.getByRole('menuitemradio', { name: '2\u00d7' }))
    expect(setPlaybackRate).toHaveBeenCalledWith(2)
    // The panel stays, for the skip length beside it; the label says the new
    // speed at once rather than a quarter-second later when the poll catches up.
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(screen.getByTestId('speed-button')).toHaveTextContent('2\u00d7')
  })

  it('ticks the speed in use', () => {
    renderOverEmbed({}, { getPlaybackRate: () => 0.5 })
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTestId('speed-button'))
    // The ticked row carries the check mark in its accessible name.
    expect(screen.getByRole('menuitemradio', { name: /0\.5\u00d7/ })).toBeChecked()
  })

  it('opens while a pointer is over it, and a click there leaves it open', () => {
    renderOverEmbed({})
    const group = screen.getByTestId('speed-button').parentElement!
    fireEvent.pointerEnter(group, { pointerType: 'mouse' })
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('speed-button'))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.pointerLeave(group, { pointerType: 'mouse' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('closes on a click elsewhere, choosing nothing', () => {
    const setPlaybackRate = vi.fn()
    renderOverEmbed({}, { setPlaybackRate })
    fireEvent.click(screen.getByTestId('speed-button'))
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(setPlaybackRate).not.toHaveBeenCalled()
  })

  it('follows a speed changed from outside — the keyboard shortcuts', () => {
    let rate = 1
    renderOverEmbed({}, { getPlaybackRate: () => rate })
    act(() => { vi.advanceTimersByTime(300) })
    rate = 1.75
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.75\u00d7')
  })

  it('shows a speed set behind the embed’s back, which it goes on calling 1×', () => {
    // The embed's time carried on at 1× between the video's reports of where
    // it really is, at 1.5×, every half second.
    const start = performance.now()
    let report = { at: start, r: 0 }
    const truth = () => ((performance.now() - start) / 1000) * 1.5
    const { player } = renderOverEmbed({}, {
      getPlaybackRate: () => 1,
      getCurrentTime: () => {
        const now = performance.now()
        if (now - report.at >= 500) report = { at: now, r: truth() }
        return report.r + (now - report.at) / 1000
      },
    })
    player._state(1)
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.5\u00d7')
    // Paused, it still says so.
    player._state(2)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.5\u00d7')
  })

  it('follows a <video>’s own ratechange, even while it is paused', () => {
    const el = withDuration(videoEl(), 600)
    render(<LocalControls videoRef={{ current: el }} src="/x" hovering onFullscreen={vi.fn()} />)
    el.playbackRate = 1.25
    act(() => { fireEvent(el, new Event('ratechange')) })
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.25\u00d7')
  })

  it('offers the speeds you chose, not the ones it ships with', () => {
    setSpeedDefaults([1, 3])
    renderOverEmbed()
    fireEvent.click(screen.getByTestId('speed-button'))
    // Fastest first, and the ticked row carries the check mark with it.
    const speeds = within(screen.getByRole('group', { name: 'Speed' }))
    expect(speeds.getAllByRole('menuitemradio').map((b) => b.textContent)).toEqual(['3\u00d7', '\u27131\u00d7'])
    setSpeedDefaults(undefined)
  })

  it('is there on a broadcast too, for catching up from behind', () => {
    liveEmbed(600, 300)
    expect(screen.getByTestId('speed-button')).toBeInTheDocument()
  })

  it('keeps a faster speed behind the edge, and drops to 1× on reaching it', () => {
    let rate = 1.5
    const setPlaybackRate = vi.fn((r: number) => { rate = r })
    const { player } = renderOverEmbed({}, {
      getDuration: () => 600,
      getVideoData: () => ({ isLive: true }),
      getPlaybackRate: () => rate,
      setPlaybackRate,
    })
    act(() => { player._set(300); vi.advanceTimersByTime(300) })
    expect(setPlaybackRate).not.toHaveBeenCalled()
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.5\u00d7')
    // Caught up: faster than the broadcast airs is just waiting for it.
    act(() => { player._set(596); vi.advanceTimersByTime(300) })
    expect(setPlaybackRate).toHaveBeenCalledWith(1)
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1\u00d7')
  })

  it('steps speed up and down with the +/- buttons inside the speed menu', () => {
    const setPlaybackRate = vi.fn()
    renderOverEmbed({}, { getPlaybackRate: () => 1, setPlaybackRate })
    fireEvent.click(screen.getByTestId('speed-button'))

    fireEvent.click(screen.getByRole('button', { name: 'Faster by a step' }))
    expect(setPlaybackRate).toHaveBeenLastCalledWith(1.1)
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.1\u00d7')

    fireEvent.click(screen.getByRole('button', { name: 'Slower by a step' }))
    expect(setPlaybackRate).toHaveBeenLastCalledWith(1)
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1\u00d7')
  })

  it('cycles to the next speed or skip length when clicked while hovered', () => {
    const setPlaybackRate = vi.fn()
    renderOverEmbed({}, { getPlaybackRate: () => 1, setPlaybackRate })
    const group = screen.getByTestId('speed-button').parentElement!
    fireEvent.pointerEnter(group, { pointerType: 'mouse' })

    fireEvent.click(screen.getByTestId('speed-button'))
    expect(setPlaybackRate).toHaveBeenLastCalledWith(1.25)
    expect(screen.getByTestId('speed-button')).toHaveTextContent('1.25\u00d7')

    const beforeSkip = screen.getByTestId('skip-button').textContent
    fireEvent.click(screen.getByTestId('skip-button'))
    expect(screen.getByTestId('skip-button').textContent).not.toBe(beforeSkip)
  })
})

// ── The control bar ──────────────────────────────────────────────────

function fakePlayer(over: Partial<PlayerApi> = {}) {
  let time = 0
  let muted = false
  let state = 2
  return {
    setVolume: vi.fn(), getVolume: () => 100,
    isMuted: () => muted,
    mute: vi.fn(() => { muted = true }),
    unMute: vi.fn(() => { muted = false }),
    playVideo: vi.fn(() => { state = 1 }),
    pauseVideo: vi.fn(() => { state = 2 }),
    getPlayerState: () => state,
    getCurrentTime: () => time,
    getDuration: () => 600,
    seekTo: vi.fn((s: number) => { time = s }),
    _set: (t: number) => { time = t },
    _state: (s: number) => { state = s },
    ...over,
  }
}

/** The bar over the embed, which is polled rather than event-driven. */
function renderOverEmbed(
  props: Partial<Parameters<typeof LocalControls>[0]> = {},
  playerOver: Partial<PlayerApi> = {},
) {
  const player = fakePlayer(playerOver)
  const ref = createRef<PlayerApi | null>() as { current: PlayerApi | null }
  ref.current = player
  const out = render(
    <LocalControls player={ref} hovering onFullscreen={vi.fn()} {...props} />
  )
  return { ...out, player, ref }
}

beforeEach(() => { localStorage.clear(); vi.useFakeTimers({ shouldAdvanceTime: true }) })
afterEach(() => { vi.useRealTimers() })

// The bar measures the track to turn a click into a time; jsdom gives every
// element a zero-size rect, so it has to be supplied. jsdom also has no pointer
// capture, and the drag handler takes it before seeking — without a stub it
// throws and the seek never happens.
function trackAt(el: HTMLElement, left = 0, width = 400) {
  el.getBoundingClientRect = () => ({ left, width, right: left + width, top: 0, bottom: 8, height: 8, x: left, y: 0, toJSON: () => ({}) })
  el.setPointerCapture = vi.fn()
  el.releasePointerCapture = vi.fn()
  return el
}

const bar = (container: HTMLElement) => trackAt(container.querySelector('.group\\/bar') as HTMLElement)

describe('LocalControls — the clock', () => {
  it('shows position and duration', () => {
    const { player } = renderOverEmbed()
    act(() => { player._set(65) })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByText('1:05 / 10:00')).toBeInTheDocument()
  })

  it('follows the embed by polling, since it never tells us anything', () => {
    const { player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByText('0:00 / 10:00')).toBeInTheDocument()
    act(() => { player._set(30) })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByText('0:30 / 10:00')).toBeInTheDocument()
  })
})

describe('LocalControls — play and pause', () => {
  it('plays a paused video', () => {
    const { player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTitle('Play (K)'))
    expect(player.playVideo).toHaveBeenCalled()
  })

  it('pauses a playing one', () => {
    const { player } = renderOverEmbed()
    act(() => { player._state(1) })
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTitle('Pause (K)'))
    expect(player.pauseVideo).toHaveBeenCalled()
  })

  it('treats buffering as running, so a stall does not flip the button', () => {
    const { player } = renderOverEmbed()
    act(() => { player._state(3) })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTitle('Pause (K)')).toBeInTheDocument()
  })
})

describe('LocalControls — the page’s own buttons', () => {
  it('puts the next-video control right after play/pause', () => {
    const { container } = renderOverEmbed({
      nextControl: <button data-testid="next">next</button>,
    })
    const buttons = Array.from(container.querySelectorAll('button'))
    const play = buttons.findIndex((b) => b.getAttribute('title')?.startsWith('Play'))
    const next = buttons.findIndex((b) => b.dataset.testid === 'next')
    expect(next).toBe(play + 1)
  })
})

describe('LocalControls — the volume group', () => {
  it('mutes and unmutes', () => {
    const { player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTitle('Mute (M)'))
    expect(player.mute).toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTitle('Unmute (M)'))
    expect(player.unMute).toHaveBeenCalled()
  })

  it('writes to the shared volume, so a level set here follows you', () => {
    renderOverEmbed()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '40' } })
    expect(JSON.parse(localStorage.getItem('yt-feed-audio-v1')!)).toEqual({ volume: 40 })
  })

  it('dragging off zero unmutes, so the slider is never moving in silence', () => {
    const { player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTitle('Mute (M)'))
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '30' } })
    expect(player.unMute).toHaveBeenCalled()
  })

  it('dragging to zero does not unmute', () => {
    const { player } = renderOverEmbed()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '0' } })
    expect(player.unMute).not.toHaveBeenCalled()
  })

  it('shows the level as a percentage beside the slider', () => {
    renderOverEmbed()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '40' } })
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('40%')
  })

  it('the readout says 0% while muted, like the slider', () => {
    renderOverEmbed()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '80' } })
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTitle('Mute (M)'))
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('0%')
  })

  it('the slider moves in steps of 5, so the readout never lands on 48%', () => {
    renderOverEmbed()
    expect(screen.getByLabelText('Volume')).toHaveAttribute('step', '5')
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '48' } })
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('50%')
  })

  it('reads zero while muted, whatever the shared level is', () => {
    const { player } = renderOverEmbed()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '80' } })
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTitle('Mute (M)'))
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByLabelText('Volume')).toHaveValue('0')
  })
})

describe('LocalControls — scrubbing', () => {
  it('a click on the track seeks to that fraction of the video', () => {
    const { container, player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.pointerDown(bar(container), { clientX: 100, pointerId: 1 })
    expect(player.seekTo).toHaveBeenCalledWith(150, true)  // 25% of 600s
  })

  it('dragging keeps seeking', () => {
    const { container, player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    const track = bar(container)
    fireEvent.pointerDown(track, { clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(track, { clientX: 200, pointerId: 1 })
    expect(player.seekTo).toHaveBeenLastCalledWith(300, true)
  })

  it('stops seeking once the drag ends', () => {
    const { container, player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    const track = bar(container)
    fireEvent.pointerDown(track, { clientX: 100, pointerId: 1 })
    fireEvent.pointerUp(track, { pointerId: 1 })
    vi.mocked(player.seekTo).mockClear()
    fireEvent.pointerMove(track, { clientX: 300, pointerId: 1 })
    expect(player.seekTo).not.toHaveBeenCalled()
  })

  it('clamps a drag past either end of the track', () => {
    const { container, player } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    const track = bar(container)
    fireEvent.pointerDown(track, { clientX: -50, pointerId: 1 })
    expect(player.seekTo).toHaveBeenLastCalledWith(0, true)
    fireEvent.pointerMove(track, { clientX: 9999, pointerId: 1 })
    expect(player.seekTo).toHaveBeenLastCalledWith(600, true)
  })

  it('shows the hovered timestamp', () => {
    const { container } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.pointerMove(bar(container), { clientX: 200, pointerId: 1 })
    expect(screen.getByText('5:00')).toBeInTheDocument()
  })
})

describe('previewLeft — where the popup sits', () => {
  // Asserted on the CSS rather than the element: jsdom discards a `clamp()`
  // outright (the property reads back empty), so the DOM can't answer this.

  it('should follow the cursor through the middle', () => {
    expect(previewLeft(0.5)).toBe('clamp(132px, 50.00%, calc(100% - 132px))')
  })

  it('should stop short of both ends rather than sit flush in the corner', () => {
    // 132 = half the 240px popup, since it's centred on the cursor, + the bar's
    // own 12px gutter — so at either extreme its edge lines up with the end of
    // the TRACK, not the edge of the video. Both terms derive from the popup's
    // width; this is really pinning that they still track it.
    expect(previewLeft(0)).toContain('clamp(132px,')
    expect(previewLeft(1)).toContain('calc(100% - 132px)')
  })
})

describe('LocalControls — unified volume, boost, wheel, and Balanced Volume', () => {
  // jsdom has no WebAudio, so the graph is stubbed. What's worth testing is
  // WHEN it's built, what gain it sets, and how the unified slider / wheel /
  // Balanced Volume toggle behave.
  function stubAudio() {
    const gains: { gain: { value: number } }[] = []
    const node = { connect: () => node }
    const param = () => ({ value: 0 })
    const compressor = {
      ...node, threshold: param(), knee: param(), ratio: param(),
      attack: param(), release: param(),
    }
    const ctx = {
      currentTime: 0,
      createGain: () => { const g = { gain: { value: 1 } }; gains.push(g); return g },
      createDynamicsCompressor: () => compressor,
      createMediaElementSource: () => node,
      resume: () => Promise.resolve(),
      close: () => Promise.resolve(),
    }
    const ctor = vi.fn(function () { return ctx })
    ;(window as unknown as { AudioContext: unknown }).AudioContext = ctor
    // Second gain node in the graph is manualGain (first is autoGain).
    return { gains, compressor, ctor }
  }

  function renderLocal(src = '/api/downloads/a/file') {
    const videoRef = createRef<HTMLVideoElement>() as { current: HTMLVideoElement | null }
    videoRef.current = withDuration(videoEl(), 600)
    const out = render(
      <LocalControls videoRef={videoRef} src={src} hovering onFullscreen={vi.fn()} />
    )
    return { ...out, videoRef }
  }

  afterEach(() => {
    setBalancedVolume(false)
    setAudioVolume(50)
    delete (window as unknown as { AudioContext?: unknown }).AudioContext
  })

  it('offers boost headroom and Balanced Volume on a file we serve', () => {
    stubAudio()
    renderLocal()
    expect(screen.getByLabelText('Volume')).toHaveAttribute('max', String(UNIFIED_MAX))
    expect(screen.getByTestId('balanced-volume-button')).toBeInTheDocument()
  })

  it('caps at 100% and omits Balanced Volume over an embed without extension support', () => {
    stubAudio()
    renderOverEmbed()
    expect(screen.getByLabelText('Volume')).toHaveAttribute('max', '100')
    expect(screen.queryByTestId('balanced-volume-button')).not.toBeInTheDocument()
  })

  it('caps at 100% without WebAudio', () => {
    renderLocal()
    expect(screen.getByLabelText('Volume')).toHaveAttribute('max', '100')
    expect(screen.queryByTestId('balanced-volume-button')).not.toBeInTheDocument()
  })

  it('builds nothing until you boost past 100% or turn on Balanced Volume', () => {
    const { ctor } = stubAudio()
    renderLocal()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '80' } })
    expect(ctor).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '120' } })
    expect(ctor).toHaveBeenCalledTimes(1)
  })

  it('maps the unified slider cleanly across 0–100% and 125–350% boost', () => {
    expect(unifiedToAudio(50)).toEqual({ volume: 50, boost: 1 })
    expect(unifiedToAudio(100)).toEqual({ volume: 100, boost: 1 })
    expect(unifiedToAudio(105)).toEqual({ volume: 100, boost: 1.25 })
    expect(unifiedToAudio(120)).toEqual({ volume: 100, boost: 2 })
    expect(unifiedToAudio(150)).toEqual({ volume: 100, boost: 3.5 })
    expect(audioToUnified(100, false, 2, true)).toBe(120)
    expect(volumeDisplayPercent(100, false, 2, true)).toBe(200)
  })

  it('amplifies past 100% on the unified slider and shows the boosted percentage', () => {
    const { gains } = stubAudio()
    renderLocal()
    // 130 => 100% normal + 2.5× boost => 250%
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '130' } })
    expect(gains[1].gain.value).toBe(2.5)
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('250%')
  })

  it('adjusts volume and crosses smoothly into boost with the mouse wheel', () => {
    const { gains } = stubAudio()
    setAudioVolume(95)
    renderLocal()
    const group = screen.getByTestId('volume-group')
    fireEvent.wheel(group, { deltaY: -100 })
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('100%')
    fireEvent.wheel(group, { deltaY: -100 })
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('125%')
    expect(gains[1].gain.value).toBe(1.25)
    fireEvent.wheel(group, { deltaY: 100 })
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('100%')
    expect(gains[1].gain.value).toBe(1)
  })

  it('toggles Balanced Volume and configures the leveling compressor', () => {
    const { compressor, ctor } = stubAudio()
    renderLocal()
    const btn = screen.getByTestId('balanced-volume-button')
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    expect(ctor).toHaveBeenCalledTimes(1)
    expect(compressor.threshold.value).toBe(-14)
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    expect(compressor.threshold.value).toBe(-6)
  })

  it('drops manual boost back to normal on the next video', () => {
    const { gains, ctor } = stubAudio()
    const videoRef = createRef<HTMLVideoElement>() as { current: HTMLVideoElement | null }
    videoRef.current = withDuration(videoEl(), 600)
    const { rerender } = render(
      <LocalControls videoRef={videoRef} src="/one" hovering onFullscreen={vi.fn()} />
    )
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '140' } })
    expect(gains[1].gain.value).toBe(3)
    rerender(<LocalControls videoRef={videoRef} src="/two" hovering onFullscreen={vi.fn()} />)
    expect(gains[1].gain.value).toBe(1)
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('100%')
    expect(ctor).toHaveBeenCalledTimes(1)
  })
})

describe('LocalControls — the boost and Balanced Volume over the embed', () => {
  function sendMsg(data: unknown, origin: string, source: unknown) {
    const ev = new MessageEvent('message', { data, origin })
    Object.defineProperty(ev, 'source', { value: source })
    window.dispatchEvent(ev)
  }

  function renderWithFrame(src = 'https://www.youtube.com/embed/abc') {
    const post = vi.fn()
    const frameWindow = { postMessage: post }
    const host = document.createElement('div')
    const frame = document.createElement('iframe')
    frame.src = src
    Object.defineProperty(frame, 'contentWindow', { value: frameWindow })
    host.appendChild(frame)
    const hostRef = { current: host as HTMLElement | null }
    const out = renderOverEmbed({ embedHost: hostRef })
    const origin = new URL(src).origin
    const ready = () => act(() => {
      sendMsg({ __ytFeed: 'boost', op: 'ready' }, origin, frameWindow)
    })
    return { ...out, post, frameWindow, origin, ready }
  }

  afterEach(() => {
    setBalancedVolume(false)
    setAudioVolume(50)
  })

  it('offers nothing until the frame answers — no extension, no boost headroom', () => {
    renderWithFrame()
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByLabelText('Volume')).toHaveAttribute('max', '100')
    expect(screen.queryByTestId('balanced-volume-button')).not.toBeInTheDocument()
  })

  it('pings the frame at its own origin, looking for the extension', () => {
    const { post } = renderWithFrame()
    act(() => { vi.advanceTimersByTime(500) })
    expect(post).toHaveBeenCalledWith(
      { __ytFeed: 'boost', op: 'ping' },
      'https://www.youtube.com',
    )
  })

  it('unlocks boost headroom and Balanced Volume once the frame answers', () => {
    const { ready } = renderWithFrame()
    ready()
    expect(screen.getByLabelText('Volume')).toHaveAttribute('max', String(UNIFIED_MAX))
    expect(screen.getByTestId('balanced-volume-button')).toBeInTheDocument()
  })

  it('accepts messages from youtube-nocookie.com as well', () => {
    const { ready } = renderWithFrame('https://www.youtube-nocookie.com/embed/abc')
    ready()
    expect(screen.getByTestId('balanced-volume-button')).toBeInTheDocument()
  })

  it('rejects postMessage from untrusted origins or wrong source windows', () => {
    const { frameWindow, origin } = renderWithFrame()
    act(() => {
      sendMsg({ __ytFeed: 'boost', op: 'ready' }, 'https://evil.example', frameWindow)
      sendMsg({ __ytFeed: 'boost', op: 'ready' }, origin, { postMessage: vi.fn() })
      sendMsg({ __ytFeed: 'boost', op: 'ready' }, origin, null)
    })
    expect(screen.queryByTestId('balanced-volume-button')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Volume')).toHaveAttribute('max', '100')
  })

  it('sends boost and Balanced Volume messages into the frame', () => {
    const { post, ready } = renderWithFrame()
    ready()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '130' } })
    expect(post).toHaveBeenCalledWith(
      { __ytFeed: 'boost', op: 'set', value: 2.5 },
      'https://www.youtube.com',
    )
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('250%')

    fireEvent.click(screen.getByTestId('balanced-volume-button'))
    expect(post).toHaveBeenCalledWith(
      { __ytFeed: 'boost', op: 'balanced', enabled: true },
      'https://www.youtube.com',
    )
  })

  it('takes the frame’s word for it when the boost did not happen', () => {
    const { frameWindow, origin, ready } = renderWithFrame()
    ready()
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '130' } })
    act(() => {
      sendMsg({ __ytFeed: 'boost', op: 'result', ok: false }, origin, frameWindow)
    })
    expect(screen.getByTestId('volume-readout')).toHaveTextContent('100%')
    expect(screen.queryByTestId('balanced-volume-button')).not.toBeInTheDocument()
  })

  it('ignores messages that are not ours', () => {
    const { frameWindow, origin } = renderWithFrame()
    act(() => {
      sendMsg({ op: 'ready' }, origin, frameWindow)
      sendMsg('ready', origin, frameWindow)
    })
    expect(screen.queryByTestId('balanced-volume-button')).not.toBeInTheDocument()
  })

  it('gives up pinging rather than asking forever', () => {
    const { post } = renderWithFrame()
    act(() => { vi.advanceTimersByTime(30_000) })
    const boostCalls = post.mock.calls.filter(([m]) => (m as { __ytFeed?: string })?.__ytFeed === 'boost')
    const qualityCalls = post.mock.calls.filter(([m]) => (m as { __ytFeed?: string })?.__ytFeed === 'quality')
    const audioCalls = post.mock.calls.filter(([m]) => (m as { __ytFeed?: string })?.__ytFeed === 'audio')
    expect(boostCalls.length).toBeLessThanOrEqual(10)
    expect(qualityCalls.length).toBeLessThanOrEqual(10)
    expect(audioCalls.length).toBeLessThanOrEqual(10)
  })
})

describe('LocalControls — the scrub preview', () => {
  it('shows a frame of the file when it has one to seek', () => {
    const videoRef = createRef<HTMLVideoElement>() as { current: HTMLVideoElement | null }
    videoRef.current = withDuration(videoEl(), 600)
    const { container } = render(
      <LocalControls videoRef={videoRef} src="/api/local/videos/x/file" hovering onFullscreen={vi.fn()} />
    )
    const preview = container.querySelector('video[src="/api/local/videos/x/file"]')
    expect(preview).toBeInTheDocument()
  })

  it('shows a storyboard frame over the embed, whose frames are not ours to seek', () => {
    const { container } = renderOverEmbed({ storyboard: SB })
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.pointerMove(bar(container), { clientX: 100, pointerId: 1 })
    // 25% of 600s = 150s = frame 12 of the first sheet: third column, third row,
    // at the scale that renders a 160px tile the popup's 240px across.
    const frame = screen.getByTestId('scrub-storyboard')
    expect(frame).toHaveStyle({
      width: '240px',
      height: '135px',
      backgroundImage: `url(${SB.fragment_urls[0]})`,
      backgroundPosition: '-480px -270px',
      backgroundSize: '1200px 675px',
    })
    // Never a <video> here: there's no file to seek, which is the whole reason
    // the storyboard exists.
    expect(container.querySelector('video')).toBeNull()
  })

  it('falls back to the timestamp alone when the video has no storyboard', () => {
    const { container } = renderOverEmbed()
    expect(screen.queryByTestId('scrub-storyboard')).toBeNull()
    expect(container.querySelector('video')).toBeNull()
  })

  it('keeps the frame while the popup fades out', () => {
    // The popup fades rather than vanishing, so it still renders for a beat
    // after the cursor leaves. Reading the live (now null) hover would snap the
    // picture back to 0:00 on the way out, which reads as a glitch.
    const { container } = renderOverEmbed({ storyboard: SB })
    act(() => { vi.advanceTimersByTime(300) })
    const track = bar(container)
    fireEvent.pointerMove(track, { clientX: 100, pointerId: 1 })
    const during = screen.getByTestId('scrub-storyboard').getAttribute('style')
    fireEvent.pointerLeave(track)
    expect(screen.getByTestId('scrub-storyboard').getAttribute('style')).toBe(during)
  })
})

describe('LocalControls — chapters', () => {
  const CHAPTERS = [
    { start: 0, end: 120, title: 'Intro' },
    { start: 120, end: 450, title: 'The middle' },
    { start: 450, end: 600, title: 'Outro' },
  ]

  it('names the chapter under the cursor over the time', () => {
    const { container } = renderOverEmbed({ chapters: CHAPTERS })
    act(() => { vi.advanceTimersByTime(300) })
    // 50% of 600s = 300s, inside the second chapter.
    fireEvent.pointerMove(bar(container), { clientX: 200, pointerId: 1 })
    expect(screen.getByTestId('scrub-chapter')).toHaveTextContent('The middle')
    fireEvent.pointerMove(bar(container), { clientX: 350, pointerId: 1 })
    expect(screen.getByTestId('scrub-chapter')).toHaveTextContent('Outro')
  })

  // The cuts themselves are a CSS mask jsdom can't parse (it drops the whole
  // declaration), so they're pinned in chapters.test.ts through chapterMask.

  it('leaves the preview untitled without chapters', () => {
    const { container } = renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.pointerMove(bar(container), { clientX: 200, pointerId: 1 })
    expect(screen.queryByTestId('scrub-chapter')).toBeNull()
  })
})

describe('LocalControls — the resolution label', () => {
  it("shows YouTube's quality as a resolution over the embed", () => {
    const { container } = renderOverEmbed({}, { getPlaybackQuality: () => 'hd1080' })
    act(() => { vi.advanceTimersByTime(300) })
    expect(container).toHaveTextContent('1080p')
  })

  it('shows nothing until the player has settled on one', () => {
    // "unknown" is what the embed reports until playback starts. A label that
    // flickers a word then a number is worse than one that arrives late.
    const { container } = renderOverEmbed({}, { getPlaybackQuality: () => 'unknown' })
    act(() => { vi.advanceTimersByTime(300) })
    expect(container).not.toHaveTextContent(/\d+p/)
  })

  it("reads a file's own height instead of asking about quality", () => {
    // A downloaded file is one resolution and simply knows it — there's no
    // quality to report and localPlayer deliberately has no getPlaybackQuality.
    const videoRef = createRef<HTMLVideoElement>() as { current: HTMLVideoElement | null }
    const el = withDuration(videoEl(), 600)
    Object.defineProperty(el, 'videoHeight', { value: 720, configurable: true })
    videoRef.current = el
    const { container } = render(
      <LocalControls videoRef={videoRef} src="/x" hovering onFullscreen={vi.fn()} />
    )
    expect(container).toHaveTextContent('720p')
  })

  it('sits left of the controls the page supplies', () => {
    // Order in the right-hand group: resolution, then the page's own buttons
    // (the pin), then fullscreen.
    const { container } = renderOverEmbed(
      { extraControls: <button>PIN</button> },
      { getPlaybackQuality: () => 'hd720' }
    )
    act(() => { vi.advanceTimersByTime(300) })
    const text = container.textContent ?? ''
    expect(text.indexOf('720p')).toBeGreaterThan(-1)
    expect(text.indexOf('720p')).toBeLessThan(text.indexOf('PIN'))
  })
})

describe('LocalControls — marks on the track', () => {
  it('draws the bookmarks it is given', () => {
    renderOverEmbed({
      bookmarks: [{ id: 1, position_seconds: 150, note: '' }],
      loop: { a: null, b: null },
    })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByLabelText('Bookmark at 2:30')).toBeInTheDocument()
  })

  it('a mark seeks to the moment it marks, not to where the click landed', () => {
    const { player } = renderOverEmbed({
      bookmarks: [{ id: 1, position_seconds: 150, note: '' }],
      loop: { a: null, b: null },
    })
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByLabelText('Bookmark at 2:30'))
    expect(player.seekTo).toHaveBeenCalledWith(150, true)
  })

  it('clicking a mark does not also scrub the bar it sits in', () => {
    const { player } = renderOverEmbed({
      bookmarks: [{ id: 1, position_seconds: 150, note: '' }],
      loop: { a: null, b: null },
    })
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.pointerDown(screen.getByLabelText('Bookmark at 2:30'), { pointerId: 1 })
    expect(player.seekTo).not.toHaveBeenCalled()
  })

  it('draws a running loop as PotPlayer does: ▶ at A, ◀ at B, the bar itself untouched', () => {
    renderOverEmbed({
      bookmarks: [],
      loop: { a: 150, b: 450 },   // a quarter and three quarters of the 600s player
    })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('loop-mark-a')).toHaveStyle({ left: '25%' })
    expect(screen.getByTestId('loop-mark-b')).toHaveStyle({ left: '75%' })
    expect(screen.queryAllByTestId('loop-dim')).toHaveLength(0)
  })

  it('inside a running A-B repeat, fills red only from A to the play head', () => {
    // A quarter of the 600s player to three quarters, the head halfway.
    renderOverEmbed({ bookmarks: [], loop: { a: 150, b: 450 } }, { getCurrentTime: () => 300 })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('track-fill')).toHaveStyle({ left: '25%', width: '25%' })
  })

  it('outside the passage, or with none running, fills from the start as ever', () => {
    const { unmount } = renderOverEmbed({ bookmarks: [], loop: { a: 150, b: 450 } }, { getCurrentTime: () => 60 })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('track-fill')).toHaveStyle({ left: '0%', width: '10%' })
    unmount()
    renderOverEmbed({ bookmarks: [], loop: { a: null, b: null } }, { getCurrentTime: () => 300 })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('track-fill')).toHaveStyle({ left: '0%', width: '50%' })
  })

  it('a loop that cannot run leaves the fill alone', () => {
    renderOverEmbed({ bookmarks: [], loop: { a: 450, b: 150 } }, { getCurrentTime: () => 300 })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('track-fill')).toHaveStyle({ left: '0%', width: '50%' })
  })

  it('draws no marks when it is given none', () => {
    renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.queryByLabelText(/^Bookmark/)).not.toBeInTheDocument()
  })
})

describe('LocalControls — visibility and extras', () => {
  it('is visible while the pointer is over the player', () => {
    const { container } = renderOverEmbed({ hovering: true })
    expect(container.firstElementChild).toHaveClass('opacity-100')
  })

  it('stays visible while paused, since a paused video with no controls looks broken', () => {
    const { container } = renderOverEmbed({ hovering: false })
    act(() => { vi.advanceTimersByTime(300) })
    expect(container.firstElementChild).toHaveClass('opacity-100')
  })

  it('hides while playing with the pointer away', () => {
    const { container, player } = renderOverEmbed({ hovering: false })
    act(() => { player._state(1) })
    act(() => { vi.advanceTimersByTime(300) })
    expect(container.firstElementChild).toHaveClass('opacity-0')
  })

  it('is the same gradient over either source', () => {
    // It used to go SOLID over the embed, to hide YouTube's share arrow, "More
    // videos" tray and logo sitting on that same line. The extension removes
    // them at the source now, and this bar is only ever drawn over an embed when
    // the extension is installed — so there is nothing left to paint over, and
    // one bar means one look. If this splits again, something is showing through.
    const videoRef = createRef<HTMLVideoElement>() as { current: HTMLVideoElement | null }
    videoRef.current = withDuration(videoEl(), 600)
    const { container: overFile } = render(
      <LocalControls videoRef={videoRef} src="/x" hovering onFullscreen={vi.fn()} />
    )
    const { container: overEmbed } = renderOverEmbed()
    expect(overEmbed.firstElementChild!.className).toContain('from-black/80')
    expect(overEmbed.firstElementChild!.className).not.toContain('via-black')
    expect(overFile.firstElementChild!.className).toBe(overEmbed.firstElementChild!.className)
  })

  it('calls back for fullscreen', () => {
    const onFullscreen = vi.fn()
    renderOverEmbed({ onFullscreen })
    fireEvent.click(screen.getByTitle('Fullscreen (F)'))
    expect(onFullscreen).toHaveBeenCalled()
  })

  it('places the page’s own controls in the row', () => {
    renderOverEmbed({
      leftControls: <button>Captions</button>,
      extraControls: <button>Pin</button>,
    })
    expect(screen.getByRole('button', { name: 'Captions' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pin' })).toBeInTheDocument()
  })
})

describe('LocalControls — driving a <video> instead', () => {
  it('follows the element’s own events rather than polling', () => {
    const el = withDuration(videoEl(), 600)
    const videoRef = { current: el }
    render(<LocalControls videoRef={videoRef} src="/x" hovering onFullscreen={vi.fn()} />)
    el.currentTime = 90
    act(() => { fireEvent(el, new Event('timeupdate')) })
    expect(screen.getByText('1:30 / 10:00')).toBeInTheDocument()
  })

  it('seeks the element directly', () => {
    const el = withDuration(videoEl(), 600)
    const { container } = render(
      <LocalControls videoRef={{ current: el }} src="/x" hovering onFullscreen={vi.fn()} />
    )
    act(() => { fireEvent(el, new Event('loadedmetadata')) })
    fireEvent.pointerDown(bar(container), { clientX: 200, pointerId: 1 })
    expect(el.currentTime).toBe(300)
  })

  it('plays the element', () => {
    const el = withDuration(videoEl(), 600)
    render(<LocalControls videoRef={{ current: el }} src="/x" hovering onFullscreen={vi.fn()} />)
    fireEvent.click(screen.getByTitle('Play (K)'))
    expect(el.play).toHaveBeenCalled()
  })
})

// ── Live ─────────────────────────────────────────────────────────────
//
// A broadcast has no end to run towards, so the bar stops counting down to one.
// Its "duration" is how long the stream has been up, which makes the play head's
// distance from it the only number worth showing — and the only place worth
// offering to go.

/** A player showing a broadcast that has been running for `elapsed` seconds. */
function liveEmbed(elapsed = 600, at = elapsed) {
  const out = renderOverEmbed({}, {
    getDuration: () => elapsed,
    getVideoData: () => ({ isLive: true }),
  })
  act(() => { out.player._set(at) })
  act(() => { vi.advanceTimersByTime(300) })
  return out
}

describe('LocalControls — a live broadcast', () => {
  it('says LIVE instead of counting towards an end that isn’t there', () => {
    liveEmbed()
    expect(screen.getByTestId('live-pill')).toBeInTheDocument()
    expect(screen.queryByText('10:00 / 10:00')).not.toBeInTheDocument()
  })

  it('keeps the clock for an ordinary recording', () => {
    renderOverEmbed()
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.queryByTestId('live-pill')).not.toBeInTheDocument()
    expect(screen.getByText('0:00 / 10:00')).toBeInTheDocument()
  })

  it('counts the buffer as live, so the button isn’t lit the whole time', () => {
    // A few seconds behind the edge is what pressing play gets you.
    liveEmbed(600, 596)
    expect(screen.getByTestId('live-pill')).toBeDisabled()
  })

  it('counts forward from the start of the broadcast, at the edge and behind it', () => {
    // Where you are, not how far back — the same direction the clock on a
    // recording runs, minus the total there's no such thing as.
    liveEmbed(600, 300)
    expect(screen.getByTestId('live-elapsed')).toHaveTextContent('5:00')
    expect(screen.getByTestId('live-pill')).toBeEnabled()
    liveEmbed(600, 598)
    expect(screen.getAllByTestId('live-elapsed')[1]).toHaveTextContent('9:58')
  })

  it('jumps to the edge and plays, since being behind can mean being paused', () => {
    const { player } = liveEmbed(600, 300)
    fireEvent.click(screen.getByTestId('live-pill'))
    expect(player.seekTo).toHaveBeenCalledWith(600, true)
    expect(player.playVideo).toHaveBeenCalled()
  })

  it('still scrubs back into the stream', () => {
    // The elapsed broadcast IS the track: half way along it is half an hour of
    // air time ago, which is exactly where YouTube's own live bar sends you.
    const { container, player } = liveEmbed(600)
    fireEvent.pointerDown(bar(container), { clientX: 200, pointerId: 1 })
    expect(player.seekTo).toHaveBeenCalledWith(300, true)
  })

  it('doesn’t overfill the bar when the head reads past the edge', () => {
    // The two are sampled a moment apart, so the head can sit a hair beyond.
    const { container } = liveEmbed(600, 603)
    const fill = container.querySelector('.bg-red-500') as HTMLElement
    expect(fill.style.width).toBe('100%')
  })

  it('doesn’t claim the edge before the player has loaded', () => {
    // Nothing is known yet: time and duration are both 0, and a zero gap is not
    // the same as standing at the edge.
    renderOverEmbed({}, { getDuration: () => 0, getVideoData: () => ({ isLive: true }) })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByTestId('live-pill')).toBeEnabled()
  })

  it('holds the track still while the edge moves on ahead of you', () => {
    // Watching half an hour behind, the bar is a recording's: its length is
    // the edge as it was, not as it is, so nothing slides under the play head.
    let edge = 600
    const { container, player } = renderOverEmbed({}, {
      getDuration: () => edge,
      getVideoData: () => ({ isLive: true }),
    })
    act(() => { player._set(300); vi.advanceTimersByTime(300) })
    const fill = () => (container.querySelector('.bg-red-500') as HTMLElement).style.width
    expect(fill()).toBe('50%')
    edge = 900
    act(() => { vi.advanceTimersByTime(300) })
    expect(fill()).toBe('50%')
    // Still behind the real edge, which is what the pill goes by.
    expect(screen.getByTestId('live-pill')).toBeEnabled()
  })

  it('catches the track up once, when you play into its end', () => {
    let edge = 600
    const { container, player } = renderOverEmbed({}, {
      getDuration: () => edge,
      getVideoData: () => ({ isLive: true }),
    })
    act(() => { player._set(300); vi.advanceTimersByTime(300) })
    edge = 1200
    act(() => { player._set(600); vi.advanceTimersByTime(300) })
    const fill = () => (container.querySelector('.bg-red-500') as HTMLElement).style.width
    expect(fill()).toBe('50%')
    // And holds there again while the edge keeps going.
    edge = 1500
    act(() => { player._set(660); vi.advanceTimersByTime(300) })
    expect(parseFloat(fill())).toBeCloseTo(55)
  })

  it('brings the track along when you jump to the edge', () => {
    let edge = 600
    const { container, player } = renderOverEmbed({}, {
      getDuration: () => edge,
      getVideoData: () => ({ isLive: true }),
    })
    act(() => { player._set(300); vi.advanceTimersByTime(300) })
    edge = 900
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(screen.getByTestId('live-pill'))
    expect(player.seekTo).toHaveBeenCalledWith(900, true)
    expect((container.querySelector('.bg-red-500') as HTMLElement).style.width).toBe('100%')
  })

  it('drops back to a clock when the broadcast ends under it', () => {
    const { player } = liveEmbed()
    player.getVideoData = () => ({ isLive: false })
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.queryByTestId('live-pill')).not.toBeInTheDocument()
  })

  it('drops back to a clock when you play to the end, though the flag still says live', () => {
    const { player } = liveEmbed(600, 300)
    act(() => { player._set(600); player._state(0); vi.advanceTimersByTime(300) })
    expect(screen.queryByTestId('live-pill')).not.toBeInTheDocument()
    expect(screen.getByText('10:00 / 10:00')).toBeInTheDocument()
  })
})

// ── Focus mode ───────────────────────────────────────────────────────
//
// The bar has three ways up: the pointer, the video not playing, and (in
// WatchPage) any shortcut key. Focus mode keeps only the first, for watching by
// keyboard without the bar painting itself back over the picture every time you
// press something.

describe('LocalControls — focus mode', () => {
  // The preference is module state, so clearing localStorage isn't enough to
  // undo it — one case leaving it on would turn it on for everything after.
  afterEach(() => { setFocusMode(false) })

  it('is off to begin with, so the bar behaves as it always did', () => {
    const { container } = renderOverEmbed({ hovering: false })
    act(() => { vi.advanceTimersByTime(300) })
    expect(container.firstElementChild).toHaveClass('opacity-100')  // paused
  })

  it('keeps the bar down while paused', () => {
    setFocusMode(true)
    const { container } = renderOverEmbed({ hovering: false })
    act(() => { vi.advanceTimersByTime(300) })
    expect(container.firstElementChild).toHaveClass('opacity-0')
  })

  it('still opens for the cursor — which is how you reach the button again', () => {
    setFocusMode(true)
    const { container } = renderOverEmbed({ hovering: true })
    act(() => { vi.advanceTimersByTime(300) })
    expect(container.firstElementChild).toHaveClass('opacity-100')
  })

  it('toggles from the bar, and says which way it is set', () => {
    const { container } = renderOverEmbed({ hovering: true })
    const button = screen.getByTestId('focus-button')
    expect(button).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button)
    expect(screen.getByTestId('focus-button')).toHaveAttribute('aria-pressed', 'true')
    // Turning it on with the pointer on the video doesn't yank the bar away
    // from under the cursor that just clicked it.
    expect(container.firstElementChild).toHaveClass('opacity-100')
    fireEvent.click(screen.getByTestId('focus-button'))
    expect(screen.getByTestId('focus-button')).toHaveAttribute('aria-pressed', 'false')
  })

  it('is remembered, being about how you watch rather than what', () => {
    setFocusMode(true)
    expect(localStorage.getItem('yt-feed-focus-mode-v1')).toBe('1')
    setFocusMode(false)
    expect(localStorage.getItem('yt-feed-focus-mode-v1')).toBe('0')
  })
})

describe('LocalControls — interactive quality picker', () => {
  beforeEach(() => {
    localStorage.clear()
    _resetMinQualityCache()
  })

  function mountWithEmbedBridge() {
    const host = document.createElement('div')
    const iframe = document.createElement('iframe')
    iframe.src = 'https://www.youtube.com/embed/abc12345678?enablejsapi=1'
    const postMessage = vi.fn()
    const fakeWin = { postMessage } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { value: fakeWin, configurable: true })
    host.appendChild(iframe)
    const embedHost = { current: host } as { current: HTMLElement | null }
    const rendered = renderOverEmbed({ embedHost, embedKey: 'abc12345678' })
    const emitState = (
      overrides: Record<string, unknown> = {},
      origin = 'https://www.youtube.com',
      source: unknown = fakeWin,
    ) => {
      act(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin,
          source: source as MessageEventSource,
          data: {
            __ytFeed: 'quality',
            op: 'state',
            ready: true,
            levels: ['hd2160', 'hd1440', 'hd1080', 'hd720', 'large'],
            current: 'hd1080',
            videoHeight: 1080,
            ...overrides,
          },
        }))
      })
    }
    return { ...rendered, postMessage, emitState }
  }

  it('opens a quality selector when the embed quality bridge answers and sends fixed/auto commands', () => {
    const { postMessage, emitState } = mountWithEmbedBridge()
    emitState()

    const btn = screen.getByTestId('quality-button')
    expect(btn).toHaveTextContent('1080p')
    fireEvent.click(btn)
    expect(screen.getByTestId('quality-menu')).toBeInTheDocument()
    expect(screen.getByTestId('quality-option-hd2160')).toHaveTextContent('2160p')

    postMessage.mockClear()
    fireEvent.click(screen.getByTestId('quality-option-hd2160'))
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ __ytFeed: 'quality', op: 'set', mode: 'fixed', level: 'hd2160' }),
      'https://www.youtube.com',
    )

    postMessage.mockClear()
    fireEvent.click(screen.getByTestId('quality-min-hd1080'))
    expect(localStorage.getItem('yt_feed_min_quality')).toBe('hd1080')
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ __ytFeed: 'quality', op: 'set', mode: 'auto', min: 'hd1080' }),
      'https://www.youtube.com',
    )
  })

  it('ignores quality messages from untrusted origins or foreign windows', () => {
    const { emitState } = mountWithEmbedBridge()
    emitState({}, 'https://evil.example')
    expect(screen.queryByTestId('quality-button')).toBeNull()
    emitState({}, 'https://www.youtube.com', {} as Window)
    expect(screen.queryByTestId('quality-button')).toBeNull()
  })

  it('shows direct-stream resolution tracks and syncs paired video+audio controls', () => {
    const videoRef = createRef<HTMLVideoElement>() as { current: HTMLVideoElement | null }
    const audioRef = createRef<HTMLAudioElement>() as { current: HTMLAudioElement | null }
    const v = withDuration(videoEl(), 300)
    const a = document.createElement('audio')
    Object.defineProperty(a, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true })
    Object.defineProperty(a, 'pause', { value: vi.fn(), configurable: true })
    videoRef.current = v
    audioRef.current = a

    const onSelect = vi.fn()
    render(
      <LocalControls
        videoRef={videoRef}
        audioRef={audioRef}
        hovering
        onFullscreen={vi.fn()}
        streamTracks={[
          { id: '401', height: 2160, label: '2160p' },
          { id: '137', height: 1080, label: '1080p' },
        ]}
        activeStreamTrackId="137"
        onSelectStreamTrack={onSelect}
      />,
    )

    fireEvent.click(screen.getByTestId('quality-button'))
    expect(screen.getByTestId('quality-option-401')).toHaveTextContent('2160p')
    fireEvent.click(screen.getByTestId('quality-option-401'))
    expect(onSelect).toHaveBeenCalledWith('401')

    const api = localPlayer(v, a)
    api.seekTo(42, true)
    expect(v.currentTime).toBe(42)
    expect(a.currentTime).toBe(42)
    api.setPlaybackRate?.(1.5)
    expect(v.playbackRate).toBe(1.5)
    expect(a.playbackRate).toBe(1.5)
    api.setVolume(40)
    expect(a.volume).toBeCloseTo(0.4)
  })

  it('shows audio track selector on multi-audio videos, follows audio_lang default, and remembers per channel', () => {
    localStorage.clear()
    setAudioLangDefault({ audio_lang: 'ja' })
    setAudioMemory('channel')

    const host = document.createElement('div')
    const iframe = document.createElement('iframe')
    iframe.src = 'https://www.youtube.com/embed/0e3GPea1Tyg?enablejsapi=1'
    const postMessage = vi.fn()
    const fakeWin = { postMessage } as unknown as Window
    Object.defineProperty(iframe, 'contentWindow', { value: fakeWin, configurable: true })
    host.appendChild(iframe)
    const embedHost = { current: host } as { current: HTMLElement | null }

    renderOverEmbed({ embedHost, embedKey: '0e3GPea1Tyg', channelId: 'UCtest123' })

    // Single-track video keeps the bar clean (button hidden)
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://www.youtube.com',
        source: fakeWin,
        data: {
          __ytFeed: 'audio',
          op: 'state',
          ready: true,
          tracks: [{ id: 't-en', lang: 'en-US', name: 'English (US) original', isDefault: true, isOriginal: true, isAutoDubbed: false }],
          currentId: 't-en',
        },
      }))
    })
    expect(screen.queryByTestId('audio-track-button')).toBeNull()
    // Auto-applied configured audio_lang ('ja')
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ __ytFeed: 'audio', op: 'set', lang: 'ja' }),
      'https://www.youtube.com',
    )

    // Multi-track video reveals the audio track menu
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://www.youtube.com',
        source: fakeWin,
        data: {
          __ytFeed: 'audio',
          op: 'state',
          ready: true,
          tracks: [
            { id: 't-en', lang: 'en-US', name: 'English (US) original', isDefault: true, isOriginal: true, isAutoDubbed: false },
            { id: 't-zh', lang: 'zh-Hant', name: 'Chinese (Traditional)', isDefault: false, isOriginal: false, isAutoDubbed: false },
          ],
          currentId: 't-en',
        },
      }))
    })

    const btn = screen.getByTestId('audio-track-button')
    expect(btn).toHaveTextContent('EN')
    fireEvent.click(btn)
    postMessage.mockClear()
    fireEvent.click(screen.getByTestId('audio-track-option-zh-Hant'))
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ __ytFeed: 'audio', op: 'set', trackId: 't-zh' }),
      'https://www.youtube.com',
    )
    expect(loadChannelAudioLang('UCtest123')).toBe('zh')
    expect(resolvedAudioLang('UCtest123')).toBe('zh')

    // Cleanup module settings
    setAudioLangDefault(undefined)
    setAudioMemory('default')
  })
})
