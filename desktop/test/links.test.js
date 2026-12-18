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

test("a YouTube video or channel address is the app's own page", () => {
  const { youtubePath } = require('../links')
  assert.equal(youtubePath('https://www.youtube.com/watch?v=jNQXAC9IVRw'), '/watch/jNQXAC9IVRw')
  assert.equal(youtubePath('https://www.youtube.com/watch?v=jNQXAC9IVRw&t=42s'), '/watch/jNQXAC9IVRw?t=42')
  assert.equal(youtubePath('https://youtube.com/watch?v=jNQXAC9IVRw&t=1m30s'), '/watch/jNQXAC9IVRw?t=90')
  assert.equal(youtubePath('https://youtu.be/jNQXAC9IVRw?t=5'), '/watch/jNQXAC9IVRw?t=5')
  assert.equal(youtubePath('https://www.youtube.com/shorts/jNQXAC9IVRw'), '/watch/jNQXAC9IVRw')
  assert.equal(youtubePath('https://www.youtube.com/channel/UCBR8-60-B28hp2BmDPdntcQ'), '/channel/UCBR8-60-B28hp2BmDPdntcQ')
  // Not the app's: a handle, a playlist, another site, a bad id.
  assert.equal(youtubePath('https://www.youtube.com/@YouTube'), null)
  assert.equal(youtubePath('https://www.youtube.com/playlist?list=PL123'), null)
  assert.equal(youtubePath('https://evil.example/watch?v=jNQXAC9IVRw'), null)
  assert.equal(youtubePath('https://www.youtube.com/watch?v=../../api'), null)
  assert.equal(youtubePath('javascript:alert(1)'), null)
})

test('links tagged for the browser stay out of the app, and only YouTube links get tagged', () => {
  const { BROWSER_HASH, youtubePath, markBrowserUrl } = require('../links')
  const yt = 'https://www.youtube.com/watch?v=jNQXAC9IVRw&t=42s'
  const tagged = markBrowserUrl(yt)
  assert.equal(tagged, `${yt}${BROWSER_HASH}`)
  assert.equal(youtubePath(tagged), null)
  assert.equal(markBrowserUrl('https://example.com/page'), 'https://example.com/page')
})
