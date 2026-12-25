import { test, expect, watch, seek, pause, currentTime, clearMarks, player } from './fixtures'

// Bookmarks, chapters and captions over a downloaded video. The pictures are
// the point: each is a frame grabbed from the file by a real <video> and
// <canvas>, which jsdom can only pretend to do.

const VIDEO = 'e2eMarks000'

test.beforeEach(async ({ page }) => {
  await clearMarks(page, VIDEO)
  await watch(page, VIDEO)
  await pause(page)
})

test('a bookmark shows a picture of its moment, and is still there after a reload', async ({ page }) => {
  await seek(page, 5)
  await page.keyboard.press('b')

  await page.keyboard.press('g')
  const panel = page.getByRole('complementary', { name: 'Panel on the video' })
  await panel.getByRole('tab', { name: 'Chapters, Bookmarks & Repeat' }).click()
  await panel.getByRole('tab', { name: /^Bookmarks/ }).click()
  const row = panel.getByRole('button', { name: /0:05/ })
  await expect(row).toBeVisible()
  await expect(row.getByTestId('moment-thumb')).toHaveAttribute('src', /^blob:/)

  // Opened afresh: the bookmark comes back from the server, not the page.
  await watch(page, VIDEO)
  await page.keyboard.press('g')
  await panel.getByRole('tab', { name: 'Chapters, Bookmarks & Repeat' }).click()
  await panel.getByRole('tab', { name: /^Bookmarks/ }).click()
  await expect(panel.getByRole('button', { name: /0:05/ })).toBeVisible()
})

test('the Chapters tab lists the chapters with their pictures, and a click seeks', async ({ page }) => {
  await page.keyboard.press('g')
  const panel = page.getByRole('complementary', { name: 'Panel on the video' })
  await panel.getByRole('tab', { name: 'Chapters' }).click()

  for (const title of ['Opening', 'Middle', 'Close']) {
    await expect(panel.getByRole('button', { name: title }).getByTestId('moment-thumb')).toHaveAttribute('src', /^blob:/)
  }
  await panel.getByRole('button', { name: 'Middle' }).click()
  await expect.poll(() => currentTime(page)).toBeGreaterThanOrEqual(7)
  expect(await currentTime(page)).toBeLessThan(8)
})

test('captions follow the play head', async ({ page }) => {
  await seek(page, 1)
  await page.keyboard.press('c')
  await expect(page.getByText('The first caption.')).toBeVisible()
  await seek(page, 5)
  await expect(page.getByText('The second caption.')).toBeVisible()
  await expect(page.getByText('The first caption.')).toBeHidden()
})

test('‹ and › beside the chapter name step through the chapters, and stay paused', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  await watch(page, VIDEO)
  await pause(page)
  const name = page.getByTestId('chapter-button')
  const prev = page.getByTestId('chapter-prev')
  const next = page.getByTestId('chapter-next')
  const v = (await player(page).boundingBox())!
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await expect(name).toHaveText('Opening')

  await next.click()
  await expect.poll(() => currentTime(page)).toBeCloseTo(7, 0)
  await expect(name).toHaveText('Middle')
  await next.click()
  await expect.poll(() => currentTime(page)).toBeCloseTo(14, 0)
  await expect(next).toBeDisabled()
  const t = await currentTime(page)
  await page.waitForTimeout(500)
  expect(await currentTime(page)).toBe(t)

  // A few seconds in, ‹ goes back to this chapter's start; at its start, to the one before.
  await seek(page, 18)
  await prev.click()
  await expect.poll(() => currentTime(page)).toBeCloseTo(14, 0)
  await prev.click()
  await expect.poll(() => currentTime(page)).toBeCloseTo(7, 0)
  await expect(name).toHaveText('Middle')
})
