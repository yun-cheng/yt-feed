import { expect, it, vi } from 'vitest'
import { hideBrokenPictures } from '../lib/brokenPictures'

it('blanks a picture that failed, unless its own handler found another', () => {
  vi.useFakeTimers()
  hideBrokenPictures()
  const [gone, moved] = [new Image(), new Image()]
  gone.src = 'https://example.com/a.jpg'
  moved.src = 'https://example.com/b.jpg'
  moved.onerror = () => { moved.src = 'https://example.com/c.jpg' }
  document.body.append(gone, moved)
  for (const img of [gone, moved]) img.dispatchEvent(new Event('error'))
  vi.runAllTimers()
  expect(gone.src).toMatch(/^data:image\/gif/)
  expect(moved.src).toBe('https://example.com/c.jpg')
  vi.useRealTimers()
})
