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

/** The index a tab dropped at client x would take: before the first tab whose
 *  middle is right of it. `skip` is the tab being dragged, if it's this strip's. */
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
// For main.js: where a tab dragged in from another window would go.
window.ytfeedStripIndexAt = (x) => indexAt(x, null)

function press(e, id, el) {
  if (e.button !== 0) return
  // Shown on the press, as Chrome does: the drag that may follow moves it.
  if (id !== state.active) api.select(id)
  const r = el.getBoundingClientRect()
  drag = { id, el, x0: e.clientX, y0: e.clientY, grab: e.clientX - r.left, moving: false, out: false }
  el.setPointerCapture(e.pointerId)
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', release)
  el.addEventListener('pointercancel', release)
}

function move(e) {
  if (!drag) return
  const dx = e.clientX - drag.x0
  const dy = e.clientY - drag.y0
  if (!drag.moving && Math.hypot(dx, dy) < DRAG_START) return
  drag.moving = true
  drag.el.classList.add('dragging')
  // Off the strip far enough, and it's on its way to a window of its own or
  // another window's strip.
  drag.out = e.clientY < -LEAVE || e.clientY > window.innerHeight + LEAVE ||
    e.clientX < -LEAVE || e.clientX > window.innerWidth + LEAVE
  drag.el.classList.toggle('leaving', drag.out)
  drag.el.style.transform = drag.out ? '' : `translateX(${dx}px)`
}

function release(e) {
  const d = drag
  drag = null
  if (!d) return
  d.el.removeEventListener('pointermove', move)
  d.el.removeEventListener('pointerup', release)
  d.el.removeEventListener('pointercancel', release)
  d.el.classList.remove('dragging', 'leaving')
  d.el.style.transform = ''
  if (d.moving && e.type === 'pointerup') {
    if (d.out) api.drop(d.id, e.screenX, e.screenY, d.grab)
    else {
      const to = indexAt(e.clientX, null)
      const from = state.tabs.findIndex((t) => t.id === d.id)
      if (to !== from && to !== from + 1) api.move(d.id, to)
    }
  }
  if (pending) { pending = null; render() }
}

document.getElementById('new').addEventListener('click', () => api.newTab())
const overviewButton = document.getElementById('overview')
overviewButton.addEventListener('click', () => api.overview())
window.addEventListener('resize', render)
api.onState((s) => { state = s; render() })
