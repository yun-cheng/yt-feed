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
  assert.equal(youtubePath(`https://www.youtube.com/channel/UCBR8-60-B28hp2BmDPdntcQ${BROWSER_HASH}`), null)
  assert.equal(markBrowserUrl('https://example.com/page'), 'https://example.com/page')
})

test('only http and https URLs are allowed to open externally', () => {
  const { isSafeExternalUrl } = require('../links')
  assert.equal(isSafeExternalUrl('https://www.youtube.com/watch?v=jNQXAC9IVRw'), true)
  assert.equal(isSafeExternalUrl('http://localhost:5173/'), true)
  for (const bad of [
    'file:///etc/passwd',
    'smb://evil.example/share',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'ytfeed://watch/jNQXAC9IVRw',
    'not a url',
    '',
    null,
  ]) assert.equal(isSafeExternalUrl(bad), false, String(bad))
})

test('only explicit bundled desktop HTML files under the app directory are allowed over file:', () => {
  const { isBundledDesktopFile } = require('../links')
  const { pathToFileURL } = require('node:url')
  const dir = '/Applications/YT Feed.app/Contents/Resources/app'
  const statusUrl = pathToFileURL(`${dir}/status.html`).href + '?message=Starting'
  const stripUrl = pathToFileURL(`${dir}/tabstrip.html`).href
  assert.equal(isBundledDesktopFile(statusUrl, dir, ['status.html']), true)
  assert.equal(isBundledDesktopFile(stripUrl, dir, ['tabstrip.html']), true)
  assert.equal(isBundledDesktopFile(stripUrl, dir, ['status.html']), false)
  assert.equal(isBundledDesktopFile('file:///etc/passwd', dir, ['status.html']), false)
  assert.equal(isBundledDesktopFile('file:///Applications/YT%20Feed.app/Contents/Resources/app/../evil.html', dir, ['status.html']), false)
  assert.equal(isBundledDesktopFile('file://evil.example/status.html', dir, ['status.html']), false)
  assert.equal(isBundledDesktopFile('https://example.com/status.html', dir, ['status.html']), false)
})

test('tab overview navigation allows only the app origin /tab-overview path', () => {
  const { isOverviewUrl } = require('../links')
  const isAppUrl = (u) => { try { return new URL(u).origin === 'http://localhost:47800' } catch { return false } }
  assert.equal(isOverviewUrl('http://localhost:47800/tab-overview', isAppUrl), true)
  assert.equal(isOverviewUrl('http://localhost:47800/tab-overview?x=1', isAppUrl), true)
  assert.equal(isOverviewUrl('https://evil.example/tab-overview', isAppUrl), false)
  assert.equal(isOverviewUrl('http://localhost:47800/', isAppUrl), false)
  assert.equal(isOverviewUrl('http://localhost:47800/watch/jNQXAC9IVRw', isAppUrl), false)
  assert.equal(isOverviewUrl('file:///tab-overview', isAppUrl), false)
})
