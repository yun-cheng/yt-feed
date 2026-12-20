// Draws the tabs main.js sends, and turns clicks and drags into requests back
// (strip-preload.js). It holds no tabs of its own: main.js says what there is.
'use strict'

const api = window.tabStrip
const tabsEl = document.getElementById('tabs')
let state = { tabs: [], active: null, fullscreen: false }
let drag = null          // the tab being dragged, while it is
let pending = null       // a state that came mid-drag, drawn after the drop

// Past this far the press is a drag; past this far off the strip, a drag out.
const DRAG_START = 4
const LEAVE = 28

const SVG = 'http://www.w3.org/2000/svg'
function icon(d) {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS(SVG, 'path')
  p.setAttribute('d', d)
  svg.append(p)
  return svg
}
const CLOSE = 'M4.5 4.5l7 7M11.5 4.5l-7 7'
const SOUND = 'M3 6.5h2.5L9 3.5v9L5.5 9.5H3zM11 6a3 3 0 0 1 0 4'
const MUTED = 'M3 6.5h2.5L9 3.5v9L5.5 9.5H3zM11 6.5l3 3M14 6.5l-3 3'
const PAGE = 'M4 2.5h5.5L12 5v8.5H4zM9.5 2.5V5H12'

function render() {
  if (drag) { pending = true; return }
  document.body.classList.toggle('fullscreen', !!state.fullscreen)
  overviewButton.classList.toggle('on', !!state.overview)
  overviewButton.setAttribute('aria-pressed', String(!!state.overview))
  backButton.disabled = !state.nav?.canBack
  forwardButton.disabled = !state.nav?.canForward
  const narrow = tabsEl.clientWidth / Math.max(1, state.tabs.length) < 80
  tabsEl.replaceChildren(...state.tabs.map((t) => {
    const el = document.createElement('div')
    el.className = 'tab'
    el.classList.toggle('shown', t.id === state.active)
    el.classList.toggle('narrow', narrow)
    el.classList.toggle('unseen', !!t.unseen)
    el.dataset.id = String(t.id)
    el.setAttribute('role', 'tab')
    el.setAttribute('aria-selected', String(t.id === state.active))
    el.title = t.title

    const lead = document.createElement('span')
    lead.className = 'icon'
    if (t.loading) {
      const s = document.createElement('span')
      s.className = 'spinner'
      lead.append(s)
    } else if (t.icon) {
      // The channel's avatar, or the app's own icon; the page shape if it
      // doesn't load.
      const img = document.createElement('img')
      img.alt = ''
      img.referrerPolicy = 'no-referrer'
      img.src = t.icon
      // An avatar is round; the app's own icon keeps its shape.
      if (!/\.svg($|\?)/.test(t.icon)) img.className = 'avatar'
      img.addEventListener('error', () => img.replaceWith(icon(PAGE)), { once: true })
      lead.append(img)
    } else {
      lead.append(icon(PAGE))
    }

    const title = document.createElement('span')
    title.className = 'title'
    title.textContent = t.title

    el.append(lead, title)
    if (t.audible || t.muted) {
      const sound = document.createElement('button')
      sound.className = 'sound'
      sound.title = t.muted ? 'Unmute Tab' : 'Mute Tab'
      sound.setAttribute('aria-label', sound.title)
      sound.append(icon(t.muted ? MUTED : SOUND))
      sound.addEventListener('pointerdown', (e) => e.stopPropagation())
      sound.addEventListener('click', () => api.mute(t.id))
      el.append(sound)
    }
    const close = document.createElement('button')
    close.className = 'close'
    close.title = 'Close Tab (⌘W)'
    close.setAttribute('aria-label', 'Close Tab')
    close.append(icon(CLOSE))
    close.addEventListener('pointerdown', (e) => e.stopPropagation())
    close.addEventListener('click', () => api.close(t.id))
    el.append(close)

    el.addEventListener('pointerdown', (e) => press(e, t.id, el))
    // A middle click closes, as in every browser.
    el.addEventListener('auxclick', (e) => { if (e.button === 1) api.close(t.id) })
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); api.menu(t.id) })
    return el
  }))
}

const newButton = document.getElementById('new')

// Live drag hosted from another window's pointer capture: once a dragged tab
// merges directly into this window's strip, this strip slides it left/right
// using the same layoutDrag() logic as a local drag.
let hosted = null // { id, el, els, from, rects, step, minDx, maxDx, target }

function clearHosted() {
  if (!hosted) return
  document.body.classList.remove('reordering')
  hosted.el.classList.remove('dragging')
  for (const el of hosted.els) el.style.transform = ''
  newButton.style.transform = ''
  hosted = null
}

function updateHosted(info) {
  if (!info) { clearHosted(); return }
  if (!hosted || hosted.id !== info.id) {
    clearHosted()
    const els = [...tabsEl.children]
    const el = els.find((n) => Number(n.dataset.id) === info.id)
    if (!el) return
    const from = els.indexOf(el)
    const rects = els.map((n) => n.getBoundingClientRect())
    const step = rects.length >= 2 ? rects[1].left - rects[0].left : rects[0]?.width || 0
    const r = rects[from]
    hosted = {
      id: info.id, el, els, from, rects, step,
      minDx: rects[0].left - r.left,
      maxDx: rects[rects.length - 1].right - r.right,
      target: from,
      out: false,
    }
    document.body.classList.add('reordering')
    el.classList.add('dragging')
  }
  const grab = Math.min(info.grab ?? hosted.rects[hosted.from].width / 2, hosted.rects[hosted.from].width)
  const dx = info.x - (hosted.rects[hosted.from].left + grab)
  layoutDrag(hosted, dx)
}

/** The index a tab dropped at client x would take: before the first tab whose
 *  middle is right of it. */
function indexAt(x, skip) {
  const els = [...tabsEl.children]
  let i = 0
  for (const el of els) {
    if (el.dataset.id === String(skip)) { i++; continue }
    const r = el.getBoundingClientRect()
    if (x < r.left + r.width / 2) return i
    i++
  }
  return els.length
}
// For main.js: where a tab dragged in from another window would go, or where
// a hosted direct-merged tab currently sits.
window.ytfeedStripIndexAt = (x) => indexAt(x, null)
window.ytfeedHostedTarget = () => {
  if (!hosted) return null
  const { from, target } = hosted
  return target === from ? null : (target > from ? target + 1 : target)
}

function press(e, id, el) {
  if (e.button !== 0) return
  // Shown on the press, as Chrome does: the drag that may follow moves it.
  if (id !== state.active) {
    for (const prev of tabsEl.querySelectorAll('.tab.shown')) prev.classList.remove('shown')
    el.classList.add('shown')
    api.select(id)
  }
  const els = [...tabsEl.children]
  const from = els.indexOf(el)
  const rects = els.map((n) => n.getBoundingClientRect())
  const step = rects.length >= 2 ? rects[1].left - rects[0].left : rects[0]?.width || 0
  const r = rects[from]
  drag = {
    id, el, els, from, rects, step,
    x0: e.clientX, y0: e.clientY, grab: e.clientX - r.left,
    minDx: rects[0].left - r.left,
    maxDx: rects[rects.length - 1].right - r.right,
    target: from,
    moving: false, out: false,
  }
  el.setPointerCapture(e.pointerId)
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', release)
  el.addEventListener('pointercancel', release)
  el.addEventListener('lostpointercapture', release)
}

/** Shift every other tab smoothly into the slot it would take if the dragged
 *  tab landed at `target` (or collapse the gap when dragging off the strip). */
function layoutDrag(d, dx) {
  if (d.out) {
    d.el.style.transform = ''
    for (let i = 0; i < d.els.length; i++) {
      if (i === d.from) continue
      d.els[i].style.transform = i > d.from ? `translateX(${-d.step}px)` : ''
    }
    newButton.style.transform = `translateX(${-d.step}px)`
    return
  }
  const clamped = Math.max(d.minDx, Math.min(d.maxDx, dx))
  d.el.style.transform = `translateX(${clamped}px)`
  // Swap at the 50% midpoint of every slot symmetrically — including the first
  // and last tabs (where clamped stops flush at the end of the strip).
  const target = d.step > 0
    ? Math.max(0, Math.min(d.els.length - 1, Math.round(d.from + clamped / d.step)))
    : d.from
  d.target = target
  for (let i = 0; i < d.els.length; i++) {
    if (i === d.from) continue
    let shift = 0
    if (d.from < target && i > d.from && i <= target) shift = -d.step
    else if (d.from > target && i >= target && i < d.from) shift = d.step
    d.els[i].style.transform = shift ? `translateX(${shift}px)` : ''
  }
  newButton.style.transform = ''
}

function move(e) {
  if (!drag) return
  const dx = e.clientX - drag.x0
  const dy = e.clientY - drag.y0
  if (!drag.moving && Math.hypot(dx, dy) < DRAG_START) return
  if (!drag.moving) {
    drag.moving = true
    document.body.classList.add('reordering')
    drag.el.classList.add('dragging')
  }
  const wasOut = drag.out
  // A lone tab's drag moves its whole window immediately; a multi-tab strip
  // detaches once pulled clear of the strip's edge.
  drag.out = drag.els.length === 1 ||
    e.clientY < -LEAVE || e.clientY > window.innerHeight + LEAVE ||
    e.clientX < -LEAVE || e.clientX > window.innerWidth + LEAVE
  drag.el.classList.toggle('leaving', drag.out && drag.els.length > 1)
  layoutDrag(drag, dx)
  if (drag.out || wasOut) {
    api.dragMove?.(drag.id, e.screenX, e.screenY, drag.grab, drag.out, drag.rects[drag.from].width)
  }
}

function release(e) {
  const d = drag
  drag = null
  if (!d) return
  d.el.removeEventListener('pointermove', move)
  d.el.removeEventListener('pointerup', release)
  d.el.removeEventListener('pointercancel', release)
  d.el.removeEventListener('lostpointercapture', release)
  if (typeof e.pointerId === 'number' && d.el.hasPointerCapture?.(e.pointerId)) {
    try { d.el.releasePointerCapture(e.pointerId) } catch { /* already released */ }
  }
  document.body.classList.remove('reordering')
  d.el.classList.remove('dragging', 'leaving')
  for (const el of d.els) el.style.transform = ''
  newButton.style.transform = ''
  let reorderSent = false
  if (d.moving && e.type === 'pointerup') {
    if (d.out) {
      api.drop(d.id, e.screenX, e.screenY, d.grab)
    } else if (d.target !== d.from) {
      // Put the DOM node into its new slot immediately so the strip never
      // flashes back to the old order while main.js applies the move.
      const before = d.target > d.from ? d.els[d.target + 1] || null : d.els[d.target] || null
      tabsEl.insertBefore(d.el, before)
      const to = d.target > d.from ? d.target + 1 : d.target
      api.move(d.id, to)
      reorderSent = true
    }
  }
  if (!d.out || e.type !== 'pointerup') api.dragEnd?.()
  // For an in-strip reorder, main.js sends fresh state right away so skip
  // re-rendering the stale pre-move state; for a detach (d.out), main.js
  // already sent the updated tab list without this tab, so render it now.
  if (reorderSent) pending = null
  else if (pending) { pending = null; render() }
}

newButton.addEventListener('click', () => api.newTab())
const overviewButton = document.getElementById('overview')
overviewButton.addEventListener('click', () => api.overview())
const backButton = document.getElementById('back')
const forwardButton = document.getElementById('forward')
const reloadButton = document.getElementById('reload')
const homeButton = document.getElementById('home')
backButton.addEventListener('click', () => api.back())
forwardButton.addEventListener('click', () => api.forward())
reloadButton.addEventListener('click', () => api.reload())
homeButton.addEventListener('click', () => api.home())
window.addEventListener('resize', render)
api.onIncoming?.((info) => updateHosted(info))
api.onState((s) => { clearHosted(); state = s; render() })
