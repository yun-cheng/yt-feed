const test = require('node:test')
const assert = require('node:assert/strict')
const { contextMenuItems } = require('../menus')

const APP = 'http://localhost:47800'
const isAppUrl = (u) => u.startsWith(APP)
const labels = (items) => items.map((i) => i.label || i.role || i.type)

test('a link to a page of the app opens in a new tab or window, or is copied', () => {
  const items = contextMenuItems({ linkURL: `${APP}/watch/jNQXAC9IVRw` }, isAppUrl)
  assert.deepEqual(labels(items), ['Open Link in New Tab', 'Open Link in New Window', 'separator', 'Copy Link'])
  assert.equal(items[0].url, `${APP}/watch/jNQXAC9IVRw`)
})

test('a link off the app opens in the browser', () => {
  const items = contextMenuItems({ linkURL: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' }, isAppUrl)
  assert.deepEqual(labels(items), ['Open Link in Browser', 'separator', 'Copy Link'])
})

test("a YouTube video's link opens as the app's page, or in the browser", () => {
  const yt = 'https://www.youtube.com/watch?v=jNQXAC9IVRw'
  const items = contextMenuItems({ linkURL: yt }, isAppUrl, (u) => (u === yt ? `${APP}/watch/jNQXAC9IVRw` : null))
  assert.deepEqual(labels(items), ['Open Link in New Tab', 'Open Link in New Window', 'Open Link in Browser', 'separator', 'Copy Link'])
  assert.equal(items[0].url, `${APP}/watch/jNQXAC9IVRw`)
  assert.equal(items[2].url, yt)
  assert.equal(items.at(-1).url, yt, 'the link copied is the one clicked')
})

test('a text field gets the editing items, each only as it applies', () => {
  const items = contextMenuItems({ isEditable: true, editFlags: { canPaste: true, canSelectAll: true } }, isAppUrl)
  assert.deepEqual(labels(items), ['cut', 'copy', 'paste', 'separator', 'selectAll'])
  assert.deepEqual(items.map((i) => i.enabled), [false, false, true, undefined, true])
})

test('selected text can be copied, and a selected link gets both', () => {
  assert.deepEqual(labels(contextMenuItems({ selectionText: 'hello' }, isAppUrl)), ['copy'])
  assert.deepEqual(
    labels(contextMenuItems({ linkURL: `${APP}/`, selectionText: 'My Feed' }, isAppUrl)),
    ['Open Link in New Tab', 'Open Link in New Window', 'separator', 'Copy Link', 'separator', 'copy'],
  )
})

test('anywhere else, no menu', () => {
  assert.deepEqual(contextMenuItems({}, isAppUrl), [])
  assert.deepEqual(contextMenuItems({ selectionText: '   ' }, isAppUrl), [])
  // Not a web link: nothing to open.
  assert.deepEqual(contextMenuItems({ linkURL: 'javascript:void(0)' }, isAppUrl), [])
})
