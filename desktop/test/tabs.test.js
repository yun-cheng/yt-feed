const test = require('node:test')
const assert = require('node:assert/strict')
const tabs = require('../tabs')

const APP = 'http://localhost:47800'
const isAppUrl = (u) => typeof u === 'string' && u.startsWith(APP + '/') || u === APP

test("a link's tab goes right after the one it came from; ⌘T's goes last", () => {
  assert.equal(tabs.insertIndex(4, 1), 2)
  assert.equal(tabs.insertIndex(4, 3), 4)
  assert.equal(tabs.insertIndex(4, 1, { atEnd: true }), 4)
  assert.equal(tabs.insertIndex(0, -1), 0)
})

test('closing the tab shown shows the one to its right, else its left', () => {
  // [a b c d], showing b, close b → c, which is now index 1
  assert.equal(tabs.afterClose(4, 1, 1), 1)
  // showing the last, close it → the one before
  assert.equal(tabs.afterClose(4, 3, 3), 2)
  // closing another tab keeps the one shown, wherever it moved to
  assert.equal(tabs.afterClose(4, 0, 2), 1)
  assert.equal(tabs.afterClose(4, 3, 1), 1)
  // the only tab: nothing left
  assert.equal(tabs.afterClose(1, 0, 0), -1)
})

test('⌘1–8 pick that tab if there is one; ⌘9 the last', () => {
  assert.equal(tabs.indexForNumber(1, 3), 0)
  assert.equal(tabs.indexForNumber(3, 3), 2)
  assert.equal(tabs.indexForNumber(5, 3), -1)
  assert.equal(tabs.indexForNumber(9, 3), 2)
  assert.equal(tabs.indexForNumber(9, 12), 11)
  assert.equal(tabs.indexForNumber(1, 0), -1)
})

test('next and previous go round', () => {
  assert.equal(tabs.neighbour(2, 3, 1), 0)
  assert.equal(tabs.neighbour(0, 3, -1), 2)
  assert.equal(tabs.neighbour(1, 3, 1), 2)
})

test('a dragged tab lands where it was dropped', () => {
  // [a b c d]: a dropped before d (index 3) ends up third
  assert.equal(tabs.moveTarget(0, 3, 4), 2)
  // d dropped before a ends up first
  assert.equal(tabs.moveTarget(3, 0, 4), 0)
  // dropped past the end: last
  assert.equal(tabs.moveTarget(1, 4, 4), 3)
})

test('the session keeps each window’s app tabs, titles and the one shown', () => {
  const windows = [
    { bounds: { x: 10, y: 20, width: 1200, height: 800 }, active: 2, tabs: [
      { url: `${APP}/`, title: 'My Feed' },
      { url: 'file:///status.html', title: 'Starting' },
      { url: `${APP}/watch/jNQXAC9IVRw`, title: 'Me at the zoo - My Feed', icon: 'https://yt3.example/jawed.jpg' },
    ] },
    { bounds: { x: 0, y: 0, width: 900, height: 700 }, active: 0, tabs: [{ url: 'file:///status.html', title: '' }] },
  ]
  const saved = tabs.serializeSession(windows, isAppUrl)
  assert.deepEqual(saved, { version: 1, windows: [{
    bounds: { x: 10, y: 20, width: 1200, height: 800 },
    active: 1,
    tabs: [{ url: `${APP}/`, title: 'My Feed' }, { url: `${APP}/watch/jNQXAC9IVRw`, title: 'Me at the zoo - My Feed', icon: 'https://yt3.example/jawed.jpg' }],
  }] })
  assert.deepEqual(tabs.parseSession(JSON.stringify(saved), isAppUrl), saved.windows)
})

test('a saved session is trusted for nothing', () => {
  assert.deepEqual(tabs.parseSession('not json', isAppUrl), [])
  assert.deepEqual(tabs.parseSession({ version: 2, windows: [] }, isAppUrl), [])
  const read = tabs.parseSession({ version: 1, windows: [
    { tabs: [{ url: 'https://evil.example/' }, { url: `${APP}/settings`, title: 7, icon: 'javascript:alert(1)' }], active: 5, bounds: { x: 0, y: 0, width: 10, height: 10 } },
    { tabs: [{ url: 'javascript:alert(1)' }] },
  ] }, isAppUrl)
  assert.deepEqual(read, [{ bounds: null, active: 0, tabs: [{ url: `${APP}/settings`, title: '' }] }])
})

// Openers: tabs as [{ id, opener }], as Chrome keeps them.
const strip = (...pairs) => pairs.map(([id, opener = null]) => ({ id, opener }))

test("links opened from one page line up after it, in the order opened", () => {
  // [A B]: from A, open C → after A; then D → after C, still before B.
  assert.equal(tabs.linkInsertIndex(strip([1], [2]), 1), 1)
  assert.equal(tabs.linkInsertIndex(strip([1], [3, 1], [2]), 1), 2)
  assert.equal(tabs.linkInsertIndex(strip([1], [3, 1], [4, 1], [2]), 1), 3)
  assert.equal(tabs.linkInsertIndex(strip([1], [2]), 99), 2, 'an opener gone: last')
})

test("closing a tab opened from another goes to its next sibling, else back to the opener", () => {
  // [A C D B], C and D opened from A, showing C: close C → D (now index 1).
  const t = strip([1], [3, 1], [4, 1], [2])
  assert.equal(tabs.afterCloseWithOpener(t, 1, 1), 1)
  // showing D, the last of them: close D → C, its sibling to the left.
  assert.equal(tabs.afterCloseWithOpener(t, 2, 2), 1)
  // [A C B], showing C: close C → A, though B is to its right.
  assert.equal(tabs.afterCloseWithOpener(strip([1], [3, 1], [2]), 1, 1), 0)
  // [B A C], C from A, A left of it: back to A.
  assert.equal(tabs.afterCloseWithOpener(strip([2], [1], [3, 1]), 2, 2), 1)
  // No opener: the tab to its right, as before.
  assert.equal(tabs.afterCloseWithOpener(strip([1], [2], [3]), 1, 1), 1)
  // Closing a tab not shown keeps the one shown.
  assert.equal(tabs.afterCloseWithOpener(strip([1], [3, 1], [2]), 1, 2), 1)
})

test('going to an unrelated tab forgets the openers; within the family they stay', () => {
  const t = strip([1], [3, 1], [4, 1], [2])
  assert.equal(tabs.keepsOpeners(t, 3, 1), true, 'back to its opener')
  assert.equal(tabs.keepsOpeners(t, 1, 3), true, 'to a tab it opened')
  assert.equal(tabs.keepsOpeners(t, 3, 4), true, 'to a sibling')
  assert.equal(tabs.keepsOpeners(t, 3, 2), false, 'to another tab')
  assert.equal(tabs.keepsOpeners(t, 2, 1), false)
})

test('back and forward go one page, past the player\'s own steps inside it', () => {
  assert.equal(tabs.historyStep(['/', '/history', '/'], 2, -1), 1)
  assert.equal(tabs.historyStep(['/', '/watch/a', '/watch/a', '/watch/a'], 3, -1), 0)
  assert.equal(tabs.historyStep(['/watch/a', '/watch/a', '/'], 0, 1), 2)
  assert.equal(tabs.historyStep(['/'], 0, -1), -1)
  assert.equal(tabs.historyStep(['/', '/history'], 1, 1), -1)
})
