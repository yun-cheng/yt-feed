import { test, expect, watch, seek, pause, player, currentTime } from './fixtures'
import type { Locator, Page } from '@playwright/test'

// The player's keys, on a real <video>: what each does to the element itself.

const VIDEO = 'e2ePlayer00'
/** A property of the <video>, read off the element itself. */
const prop = (page: Page, key: 'paused' | 'muted' | 'volume' | 'playbackRate') =>
  player(page).evaluate((v, k) => (v as HTMLVideoElement)[k], key)

test.beforeEach(async ({ page }) => {
  await watch(page, VIDEO)
})

// The speed badge's window settings live on the scratch server too, where the
// next test's page would pick them up: put them back as they ship.
const BADGE_PREFS = ['ytfeed:speed-badge', 'ytfeed:speed-badge-pos', 'ytfeed:skip-step']
test.afterEach(async ({ page }) => {
  await page.evaluate((keys) => Promise.all(keys.map((k) => {
    localStorage.removeItem(k)
    return fetch(`/api/prefs/${encodeURIComponent(k)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: null }),
    })
  })), BADGE_PREFS)
})

const barOpacity = (page: Page) =>
  page.getByTestId('track-rail').locator('xpath=ancestor::div[contains(@class, "bg-gradient-to-t")]')
    .evaluate((el) => Number(getComputedStyle(el).opacity))

test('k pauses and plays', async ({ page }) => {
  await page.keyboard.press('k')
  await expect.poll(() => prop(page, 'paused')).toBe(true)
  await page.keyboard.press('k')
  await expect.poll(() => prop(page, 'paused')).toBe(false)
})

test('the seek keys move the play head by their step', async ({ page }) => {
  await pause(page)
  await seek(page, 12)
  await page.keyboard.press('l')
  await expect.poll(() => currentTime(page)).toBeCloseTo(22, 0)
  await page.keyboard.press('j')
  await expect.poll(() => currentTime(page)).toBeCloseTo(12, 0)
  // The arrows skip by the length `e` picks: 10 at first, then round to 2.
  await page.keyboard.press('ArrowLeft')
  await expect.poll(() => currentTime(page)).toBeCloseTo(2, 0)
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => currentTime(page)).toBeCloseTo(12, 0)
  await page.keyboard.press('e')
  await page.keyboard.press('ArrowLeft')
  await expect.poll(() => currentTime(page)).toBeCloseTo(10, 0)
})

test('. and , step the speed, and the bar says so', async ({ page }) => {
  await page.keyboard.press('.')
  await expect.poll(() => prop(page, 'playbackRate')).toBeGreaterThan(1)
  const faster = await prop(page, 'playbackRate')
  await expect(page.getByRole('button', { name: 'Playback speed' })).toContainText(String(faster))
  await page.keyboard.press(',')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1)
})

test('a goes to your speed and back; s and d step it', async ({ page }) => {
  await page.keyboard.press('a')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1.3)
  await expect(page.getByTestId('speed-badge')).toHaveText('1.3x/10')
  await page.keyboard.press('d')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1.4)
  await page.keyboard.press('a')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1)
  // Back to the speed you were at, not the setting's.
  await page.keyboard.press('a')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1.4)
  await page.keyboard.press('s')
  await page.keyboard.press('s')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1.2)
})

test('z and x skip when tapped, and e changes how far', async ({ page }) => {
  await pause(page)
  await seek(page, 12)
  await page.keyboard.press('x')
  await expect.poll(() => currentTime(page)).toBeCloseTo(22, 0)
  await page.keyboard.press('e')
  await expect(page.getByTestId('speed-badge')).toHaveText('1x/2')
  await page.keyboard.press('z')
  await expect.poll(() => currentTime(page)).toBeCloseTo(20, 0)
})

test('x held plays fast until let go; z held, slow', async ({ page }) => {
  await page.keyboard.down('x')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(2)
  const at = await currentTime(page)
  await page.keyboard.up('x')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1)
  expect(await currentTime(page)).toBeLessThan(at + 5)  // a hold doesn't also skip
  await page.keyboard.down('z')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(0.4)
  await page.keyboard.up('z')
  await expect.poll(() => prop(page, 'playbackRate')).toBe(1)
})

test('v takes the badge down, after which a key shows it for a moment', async ({ page }) => {
  const badge = page.getByTestId('speed-badge')
  await expect(badge).toBeVisible()
  await page.keyboard.press('v')
  await expect(badge).toBeVisible()  // saying it's going
  await expect(badge).toBeHidden({ timeout: 3000 })
  await page.keyboard.press('d')
  await expect(badge).toHaveText('1.1x/10')
  await expect(badge).toBeHidden({ timeout: 3000 })
})

test('the bar shows the skip length, sets it, and follows e', async ({ page }) => {
  const button = page.getByTestId('skip-button')
  const v = (await player(page).boundingBox())!
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await expect(button).toHaveText('10s')
  await button.hover()
  await page.getByRole('menuitemradio', { name: '5s' }).click()
  await expect(button).toHaveText('5s')
  await expect(page.getByTestId('speed-badge')).toHaveText('1x/5')
  await pause(page)
  await seek(page, 12)
  await page.keyboard.press('x')
  await expect.poll(() => currentTime(page)).toBeCloseTo(17, 0)
  await page.keyboard.press('e')
  await expect(button).toHaveText('10s')
})

test('one hover shows speed and skip side by side, and when the badge shows', async ({ page }) => {
  const v = (await player(page).boundingBox())!
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await page.getByTestId('speed-button').hover()
  const menu = page.getByRole('menu')
  await expect(menu.getByRole('group', { name: 'Speed', exact: true })).toBeVisible()
  // Across to the skip button: still the one panel.
  await page.getByTestId('skip-button').hover()
  await menu.getByRole('group', { name: 'Skip' }).getByRole('menuitemradio', { name: '2s' }).click()
  await expect(page.getByTestId('skip-button')).toHaveText('2s')
  await menu.getByRole('group', { name: 'Speed', exact: true }).getByRole('menuitemradio', { name: '1.5×' }).click()
  await expect(page.getByTestId('speed-button')).toHaveText('1.5×')

  const badge = page.getByTestId('speed-badge')
  await menu.getByRole('menuitemradio', { name: 'Briefly' }).click()
  // Playing, with the pointer off the video: the bar fades, and the badge with it.
  await page.mouse.move(v.x + v.width / 2, v.y - 40)
  await expect(badge).toBeHidden({ timeout: 5000 })
  await page.keyboard.press('d')
  await expect(badge).toHaveText('1.6x/2')
  await expect(badge).toBeHidden({ timeout: 3000 })
  // Paused, the bar stays up, and the badge stays with it.
  await page.keyboard.press('k')
  await expect(badge).toBeVisible()
  await page.waitForTimeout(2500)
  await expect(badge).toBeVisible()
  await page.keyboard.press('k')
  await page.getByTestId('speed-button').hover()
  await menu.getByRole('menuitemradio', { name: 'Always' }).click()
  await page.waitForTimeout(1500)
  await expect(badge).toBeVisible()
})

test('the badge grows with the video', async ({ page }) => {
  const size = async () => parseFloat(await page.getByTestId('speed-badge').evaluate((b) => getComputedStyle(b).fontSize))
  await page.setViewportSize({ width: 900, height: 800 })
  const small = await size()
  await page.setViewportSize({ width: 1800, height: 1200 })
  await expect.poll(size).toBeGreaterThan(small * 1.3)
})

test('the badge drags anywhere on the video, stays there, and never pauses it', async ({ page }) => {
  const badge = page.getByTestId('speed-badge')
  const v = (await player(page).boundingBox())!
  const b = (await badge.boundingBox())!
  await page.mouse.move(b.x + 4, b.y + 4)
  await page.mouse.down()
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2, { steps: 5 })
  await page.mouse.up()
  const moved = (await badge.boundingBox())!
  expect(moved.x).toBeGreaterThan(v.x + v.width / 2 - 20)
  expect(moved.y).toBeGreaterThan(v.y + v.height / 2 - 20)
  expect(await prop(page, 'paused')).toBe(false)
  // Pulled past the edge, it stops at the edge.
  await page.mouse.move(moved.x + 4, moved.y + 4)
  await page.mouse.down()
  await page.mouse.move(v.x + v.width + 300, v.y + v.height + 300, { steps: 5 })
  await page.mouse.up()
  const edge = (await badge.boundingBox())!
  expect(edge.x + edge.width).toBeLessThanOrEqual(v.x + v.width + 1)
  expect(edge.y + edge.height).toBeLessThanOrEqual(v.y + v.height + 1)
  // Kept, as a share of the video, for the next one.
  const kept = JSON.parse((await page.evaluate(() => localStorage.getItem('ytfeed:speed-badge-pos')))!)
  expect(kept.x).toBeGreaterThan(0.8)
  await watch(page, VIDEO)
  await expect.poll(async () => (await badge.boundingBox())!.x).toBeGreaterThan(v.x + v.width * 0.8)
})

test('m mutes and unmutes, and the arrows set the volume', async ({ page }) => {
  await page.keyboard.press('m')
  await expect.poll(() => prop(page, 'muted')).toBe(true)
  await page.keyboard.press('m')
  await expect.poll(() => prop(page, 'muted')).toBe(false)

  const before = Number(await prop(page, 'volume'))
  await page.keyboard.press('ArrowDown')
  await expect.poll(() => prop(page, 'volume')).toBeLessThan(before)
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => prop(page, 'volume')).toBeCloseTo(before, 2)
})

/** Raise the volume's popup, as a person would: the pointer onto the playing
 *  video brings the bar up, then onto the volume button. */
async function volumePopup(page: Page) {
  const v = (await player(page).boundingBox())!
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await page.getByRole('button', { name: /^Mute/ }).hover()
}

test('a volume key shows a hint over the video only while the bar is down', async ({ page }) => {
  const hint = page.getByTestId('volume-hint')
  const v = (await player(page).boundingBox())!
  await page.mouse.move(v.x + v.width / 2, v.y + v.height + 40)  // below the player
  await expect.poll(() => barOpacity(page)).toBe(0)
  await page.keyboard.press('ArrowUp')
  await expect(hint).toContainText('55%')
  const shape = (bar: Locator) => bar.evaluate((el) => {
    const [a, b] = [...el.children].map((c) => c.getBoundingClientRect())
    return [el.childElementCount, el.clientWidth, a.height, b.left - a.right].map((n) => Math.round(n * 10) / 10)
  })
  const hintShape = await shape(hint.getByTestId('volume-blocks'))
  await expect(hint).toBeHidden()

  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await expect.poll(() => barOpacity(page)).toBe(1)
  await page.keyboard.press('ArrowUp')
  await expect(page.getByTestId('volume-readout')).toHaveText('60%')
  await page.getByRole('button', { name: /^Mute/ }).hover()  // opens the volume panel
  await expect(page.getByTestId('volume-blocks')).toBeVisible()
  expect(hintShape).toEqual(await shape(page.getByTestId('volume-blocks')))
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await expect(hint).toHaveCount(0)
  await page.keyboard.press('m')
  await expect(page.getByTestId('volume-readout')).toHaveText('0%')
  await expect(hint).toHaveCount(0)

  // Left still, the pointer lets the bar go down; the key brings it back at once.
  await page.keyboard.press('m')
  await expect.poll(() => barOpacity(page), { timeout: 8000 }).toBe(0)
  await page.keyboard.press('ArrowDown')
  expect(await hint.count()).toBe(0)
  await expect.poll(() => barOpacity(page)).toBe(1)
})

test('pressing a block of the volume bar fills up to it, and the left end is silence', async ({ page }) => {
  await volumePopup(page)
  const blocks = page.getByTestId('volume-blocks').locator('> div')
  for (const [i, across] of [[0, 0.5], [3, 0.1], [6, 0.9], [9, 0.5]]) {
    const b = (await blocks.nth(i).boundingBox())!
    await page.mouse.click(b.x + b.width * across, b.y + b.height / 2)
    await expect(page.getByTestId('volume-readout')).toHaveText(`${(i + 1) * 10}%`)
  }
  const first = (await blocks.first().boundingBox())!
  await page.mouse.move(first.x + 40, first.y + 3)
  await page.mouse.down()
  await page.mouse.move(first.x - 8, first.y + 3, { steps: 4 })
  await page.mouse.up()
  await expect(page.getByTestId('volume-readout')).toHaveText('0%')
})

test('balanced volume is on, plays through it, and another way is for this video until it’s made the default', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const chosen = (way: string) => expect(page.getByTestId(`balance-option-${way}`)).toHaveAttribute('aria-checked', 'true')
  await volumePopup(page)
  await chosen('video')
  for (const way of ['voices', 'off']) {
    await volumePopup(page)
    await page.getByTestId(`balance-option-${way}`).click()
    await chosen(way)
    // The sound runs through WebAudio, and the video plays on through it.
    const from = await currentTime(page)
    await expect.poll(() => currentTime(page)).toBeGreaterThan(from + 1)
  }

  await watch(page, 'e2eMarks000')
  await volumePopup(page)
  await chosen('video')
  await page.getByTestId('balance-option-voices').click()
  await page.getByTestId('balance-set-default').click()

  await watch(page, 'e2ePlayer00')
  await volumePopup(page)
  await chosen('voices')
  expect(errors).toEqual([])
})

test('focus mode keeps the bar down while paused, until the pointer is over the video', async ({ page }) => {
  const opacity = () => barOpacity(page)
  const away = async () => {
    const v = (await player(page).boundingBox())!
    await page.mouse.move(v.x + v.width / 2, v.y + v.height + 40)  // below the player
  }

  // Ordinarily, a paused player keeps its bar.
  await pause(page)
  await away()
  await page.waitForTimeout(500)
  expect(await opacity()).toBe(1)

  await page.getByTestId('focus-button').click()
  await expect(page.getByTestId('focus-button')).toHaveAttribute('aria-pressed', 'true')
  await away()
  await expect.poll(opacity).toBe(0)

  const v = (await player(page).boundingBox())!
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await expect.poll(opacity).toBe(1)

  // A preference, not a page state: it's still on after a reload.
  await page.reload()
  await expect(page.getByTestId('focus-button')).toHaveAttribute('aria-pressed', 'true')
})

test('resting on the middle of the panel’s edge shows the panel until the pointer leaves it; only the button and g keep it', async ({ page }) => {
  const panel = page.getByRole('complementary', { name: 'Panel on the video' })
  const v = (await player(page).boundingBox())!
  const edge = page.getByTestId('panel-edge')
  const e = (await edge.boundingBox())!
  // With the controls up, a handle says where.
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await expect(edge).toHaveCSS('opacity', '1')

  // It grows with the player.
  const small = e.height
  await page.setViewportSize({ width: 1800, height: 1200 })
  await expect.poll(async () => (await edge.boundingBox())!.height).toBeGreaterThan(small * 1.2)
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect.poll(async () => (await edge.boundingBox())!.height).toBe(small)

  // Passing straight over the edge doesn't open it.
  await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2)
  await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2)
  await page.waitForTimeout(400)
  await expect(panel).toBeHidden()

  // Resting there does; leaving the panel closes it.
  await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2)
  await expect(panel).toBeVisible()
  const p = (await panel.boundingBox())!
  await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2, { steps: 4 })
  await page.waitForTimeout(300)
  await expect(panel).toBeVisible()
  await page.mouse.move(v.x + 40, v.y + v.height / 2, { steps: 4 })
  await expect(panel).toBeHidden()

  // A click in it while looking doesn't keep it.
  await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2)
  await expect(panel).toBeVisible()
  await page.mouse.click(e.x + e.width / 2, e.y + e.height / 2)
  await page.mouse.move(v.x + 40, v.y + v.height / 2, { steps: 4 })
  await expect(panel).toBeHidden()

  // `g` pressed while looking does.
  await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2)
  await expect(panel).toBeVisible()
  await page.keyboard.press('g')
  await page.mouse.move(v.x + 40, v.y + v.height / 2, { steps: 4 })
  await page.waitForTimeout(400)
  await expect(panel).toBeVisible()
})

test('the panel pushes the badge aside when it would cover it, and lets it back', async ({ page }) => {
  const badge = page.getByTestId('speed-badge')
  const panel = page.getByRole('complementary', { name: 'Panel on the video' })
  const v = (await player(page).boundingBox())!
  const b = (await badge.boundingBox())!
  // Put it near the top right, where the panel opens.
  await page.mouse.move(b.x + 4, b.y + 4)
  await page.mouse.down()
  await page.mouse.move(v.x + v.width - 30, v.y + 40, { steps: 5 })
  await page.mouse.up()
  const put = (await badge.boundingBox())!

  await page.keyboard.press('g')
  await expect(panel).toBeVisible()
  const p = (await panel.boundingBox())!
  const moved = (await badge.boundingBox())!
  expect(moved.x + moved.width).toBeLessThanOrEqual(p.x)
  expect(moved.y).toBeCloseTo(put.y, 0)

  await page.keyboard.press('g')
  await expect(panel).toBeHidden()
  await expect.poll(async () => (await badge.boundingBox())!.x).toBeCloseTo(put.x, 0)
})

test('a badge clear of the panel stays where it is', async ({ page }) => {
  const badge = page.getByTestId('speed-badge')
  const put = (await badge.boundingBox())!
  await page.keyboard.press('g')
  await expect(page.getByRole('complementary', { name: 'Panel on the video' })).toBeVisible()
  expect((await badge.boundingBox())!.x).toBeCloseTo(put.x, 0)
})
