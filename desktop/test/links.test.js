// ytfeed:// links, as the browser extension sends them and the app opens them.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { pathFor } = require('../links')

test('a video, and a video from a point in it', () => {
  assert.equal(pathFor('ytfeed://watch/jNQXAC9IVRw'), '/watch/jNQXAC9IVRw')
  assert.equal(pathFor('ytfeed://watch/jNQXAC9IVRw?t=42'), '/watch/jNQXAC9IVRw?t=42')
  assert.equal(pathFor('ytfeed://watch/jNQXAC9IVRw/'), '/watch/jNQXAC9IVRw')
})

test('a start of zero, or one that is not a number, is left out', () => {
  assert.equal(pathFor('ytfeed://watch/jNQXAC9IVRw?t=0'), '/watch/jNQXAC9IVRw')
  assert.equal(pathFor('ytfeed://watch/jNQXAC9IVRw?t=1m'), '/watch/jNQXAC9IVRw')
})

test('just bringing the app forward', () => {
  assert.equal(pathFor('ytfeed://open'), '/')
  assert.equal(pathFor('ytfeed://'), '/')
})

test("anything else goes nowhere: a link can only name a watch page", () => {
  for (const raw of [
    'ytfeed://watch/short', 'ytfeed://watch/jNQXAC9IVRw/../../api/setup',
    'ytfeed://watch/..%2F..%2Fapi', 'ytfeed://settings', 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    'ytfeed://watch/jNQXAC9IVRw%3Fx', 'not a url',
  ]) assert.equal(pathFor(raw), null, raw)
})
