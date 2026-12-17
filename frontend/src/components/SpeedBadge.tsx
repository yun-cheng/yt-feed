import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { t } from '../lib/i18n'
import { badgePosition, badgeShown, badgeText, onSpeedKeys, saveBadgePosition, type BadgePos } from '../lib/speedKeys'

const FLASH_MS = 1000
// A share of the video's width, like the captions (2.5cqw): it grows with the
// player and in fullscreen. The floor keeps it readable in a small window.
const FONT_SIZE = 'max(11px, 1.4cqw)'
// Quicker than the control bar's quarter second: the player answers from a
// value it holds, so asking costs nothing.
const FOLLOW_MS = 100
const PENDING_MS = 1000
// How far from the panel's edge it sits when pushed aside.
const AVOID_GAP = 6

// How often it looks for a speed it wasn't told of (the bar's menu).
const WATCH_MS = 150

/**
 * The speed, and how far Z and X skip, on the video: `1.5x/2`. Kept up
 * ("Always"), or ("Briefly") shown with the control bar — so it stays while
 * paused and goes when the bar fades — and for a moment whenever the speed or
 * skip length changes, by key or by menu. Drag it anywhere on the video; it
 * stays there.
 */
export default function SpeedBadge({ rate, chrome, avoid }: {
  rate: () => number
  chrome: boolean
  /** Something to keep clear of — the panel, while it's open — and the edge
   *  it's against, so the badge goes the other way. */
  avoid?: { rect: () => DOMRect | null; side: 'left' | 'right' }
}) {
  const [kept, setKept] = useState(badgeShown)
  const [flash, setFlash] = useState(false)
  const [pos, setPos] = useState<BadgePos>(badgePosition)
  const [dragging, setDragging] = useState(false)
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const timer = useRef(0)
  const el = useRef<HTMLDivElement>(null)
  const drag = useRef<{ dx: number; dy: number } | null>(null)
  // A speed a key just set, shown until the player reports it (YouTube's
  // takes a moment), or for a second at most.
  const pending = useRef<{ rate: number; until: number } | null>(null)
  // Where it's drawn instead, while the panel would cover where it's put.
  const [pushed, setPushed] = useState<string | null>(null)

  // Pushed aside by the panel the way the captions are: beside it, at the
  // same height, as soon as it opens, and back once it goes. The place you
  // chose is kept; only where it's drawn moves. After every render, as the
  // panel's box is only known once it's laid out; setting what it already
  // holds doesn't render again.
  const avoidRef = useRef(avoid)
  avoidRef.current = avoid
  useLayoutEffect(() => {
    const badge = el.current
    const box = badge?.parentElement?.getBoundingClientRect()
    const r = !dragging ? avoidRef.current?.rect() : null
    let next: string | null = null
    if (badge && box && r && box.width > 0) {
      const w = badge.offsetWidth
      const h = badge.offsetHeight
      const x = pos.x * box.width
      const y = pos.y * box.height
      const p0 = r.left - box.left
      const p1 = r.right - box.left
      if (x < p1 && x + w > p0 && y < r.bottom - box.top && y + h > r.top - box.top) {
        const to = avoidRef.current!.side === 'right' ? p0 - w - AVOID_GAP : p1 + AVOID_GAP
        next = `${Math.round(Math.max(0, Math.min(box.width - w, to)))}px`
      }
    }
    setPushed(next)
  })

  const flashNow = () => {
    setFlash(true)
    redraw()
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setFlash(false), FLASH_MS)
  }

  useEffect(() => {
    const off = onSpeedKeys((r) => {
      if (r !== undefined) pending.current = { rate: r, until: Date.now() + PENDING_MS }
      setKept(badgeShown())
      flashNow()
    })
    return () => { off(); window.clearTimeout(timer.current) }
  }, [])  // eslint-disable-line react-hooks/exhaustive-deps

  // A speed set some other way (the bar's menu) answers too. Read through a
  // ref, so the page's fresh closure each render doesn't restart it.
  const read = useRef(rate)
  read.current = rate
  useEffect(() => {
    let last = read.current()
    const id = window.setInterval(() => {
      const now = read.current()
      if (Math.abs(now - last) > 0.001) flashNow()
      last = now
    }, WATCH_MS)
    return () => window.clearInterval(id)
  }, [])  // eslint-disable-line react-hooks/exhaustive-deps

  // While it shows, follow the speed however it changes (the menu, too).
  useEffect(() => {
    if (!kept && !flash && !chrome) return
    const id = window.setInterval(redraw, FOLLOW_MS)
    return () => window.clearInterval(id)
  }, [kept, flash, chrome])

  /** The corner for a pointer at (cx, cy), kept wholly on the video. */
  const placeAt = (cx: number, cy: number): BadgePos | null => {
    const badge = el.current
    const box = badge?.parentElement?.getBoundingClientRect()
    if (!badge || !box || !drag.current || box.width === 0 || box.height === 0) return null
    const maxX = Math.max(0, box.width - badge.offsetWidth)
    const maxY = Math.max(0, box.height - badge.offsetHeight)
    const x = Math.min(maxX, Math.max(0, cx - box.left - drag.current.dx))
    const y = Math.min(maxY, Math.max(0, cy - box.top - drag.current.dy))
    return { x: x / box.width, y: y / box.height }
  }

  if (!kept && !flash && !chrome && !dragging) return null
  const reported = rate()
  const p = pending.current
  if (p && (Math.abs(reported - p.rate) < 0.001 || Date.now() > p.until)) pending.current = null
  const shown = pending.current ? pending.current.rate : reported

  const left = pushed ?? `${pos.x * 100}%`
  return (
    <div
      ref={el}
      data-testid="speed-badge"
      title={t('Drag to move')}
      // Its own clicks and drags: none of them reach the video under it, so
      // grabbing it never pauses the video.
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        const r = e.currentTarget.getBoundingClientRect()
        drag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top }
        e.currentTarget.setPointerCapture(e.pointerId)
        setDragging(true)
      }}
      onPointerMove={(e) => {
        const next = placeAt(e.clientX, e.clientY)
        if (next) setPos(next)
      }}
      onPointerUp={(e) => {
        const next = placeAt(e.clientX, e.clientY)
        drag.current = null
        setDragging(false)
        if (next) { setPos(next); saveBadgePosition(next) }
        // Let go after a flash ran out: it shows its moment again from here.
        if (!kept && !chrome) {
          setFlash(true)
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => setFlash(false), FLASH_MS)
        }
        e.currentTarget.releasePointerCapture?.(e.pointerId)
      }}
      style={{ left, top: `${pos.y * 100}%`, fontSize: FONT_SIZE }}
      className={`absolute z-20 select-none rounded-[0.25em] bg-black/50 px-[0.3em] font-mono leading-[1.4] text-white tabular-nums touch-none ${
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      }`}
    >
      {badgeText(shown)}
    </div>
  )
}
