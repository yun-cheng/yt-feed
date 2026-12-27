/**
 * A picture that doesn't load (offline, or gone from YouTube) leaves its plain
 * background instead of the browser's broken-image icon with the title spilling
 * over the badges on it. One listener for every picture: `error` doesn't bubble,
 * but it can be caught on the way down.
 */
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

export function hideBrokenPictures(root: Document = document) {
  root.addEventListener('error', (e) => {
    const img = e.target
    if (!(img instanceof HTMLImageElement) || img.src === BLANK) return
    // After the picture's own handler, which may have another address to try.
    const failed = img.src
    setTimeout(() => { if (img.src === failed) img.src = BLANK })
  }, true)
}
