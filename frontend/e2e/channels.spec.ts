import { test, expect } from './fixtures'

// The channels you follow: their list, a channel's own page, and keeping one
// off the feed.

const HIDEABLE = 'UCe2eHideable0000000000'

test('Channels lists the followed channels, and its search narrows them', async ({ page }) => {
  await page.goto('/channels')
  await expect(page.getByRole('heading', { name: 'Cooking Channel' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Feed Channel' })).toBeVisible()

  await page.getByPlaceholder('Search').fill('cook')
  await expect(page.getByRole('heading', { name: 'Cooking Channel' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Feed Channel' })).toHaveCount(0)
})

test('a channel’s page lists its own videos', async ({ page }) => {
  await page.goto('/channels')
  await page.getByRole('heading', { name: 'Cooking Channel' }).click()
  await expect(page).toHaveURL(/\/channel\/UCe2eCooking00000000000/)
  await expect(page.getByRole('link', { name: 'Soup in ten minutes', exact: true }).first()).toBeVisible()
  await expect(page.getByRole('link', { name: 'Newer but quiet', exact: true })).toHaveCount(0)
})

test('Hide channel takes its videos off the feed', async ({ page }) => {
  await page.request.delete(`/api/hidden-channels/${HIDEABLE}`)
  try {
    await page.goto('/')
    const video = page.getByRole('link', { name: 'Hide me', exact: true })
    await expect(video.first()).toBeVisible()

    const card = page.locator('div')
      .filter({ has: video })
      .filter({ has: page.getByRole('button', { name: 'More actions' }) })
      .last()
    await card.getByRole('button', { name: 'More actions' }).click()
    await page.getByRole('button', { name: 'Hide channel' }).click()
    await expect(video).toHaveCount(0)

    await page.reload()
    await expect(page.getByRole('link', { name: 'Newer but quiet', exact: true }).first()).toBeVisible()
    await expect(video).toHaveCount(0)
  } finally {
    await page.request.delete(`/api/hidden-channels/${HIDEABLE}`)
  }
})

test('a channel’s topics narrow its page to the videos about them', async ({ page }) => {
  await page.goto('/channel/UCe2eTopics000000000000')
  const kyoto = page.getByRole('link', { name: 'A week in Kyoto', exact: true })
  await expect(kyoto.first()).toBeVisible()
  await page.getByRole('button', { name: /recipes/ }).first().click()
  await expect(page.getByRole('link', { name: 'Pasta at home', exact: true }).first()).toBeVisible()
  await expect(page.getByRole('link', { name: 'Bread basics', exact: true }).first()).toBeVisible()
  await expect(kyoto).toHaveCount(0)
})

test('a channel you don’t follow shows YouTube’s lists, and back steps out of a playlist', async ({ page }) => {
  const id = 'UCe2eStranger0000000000A'
  const video = (vid: string, title: string) => ({
    youtube_id: vid, title, channel_id: id, channel_name: '', channel_thumbnail: '',
    thumbnail_url: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`, published_at: '2026-01-01T00:00:00+00:00',
    view_count: 1200, like_count: 0, duration_seconds: 60, score: 0, rough: true,
  })
  await page.route('**/api/channels/lookup*', (route) => route.fulfill({ json: {
    youtube_id: id, title: 'Stranger', description: '', thumbnail_url: '', subscriber_count: 10,
    topics: [], known: false, source: '',
  } }))
  await page.route(`**/api/channels/${id}/browse*`, (route) => {
    const p = new URL(route.request().url()).searchParams
    const head = { tabs: ['videos', 'playlists'], sorts: ['latest', 'popular', 'oldest'], title: '', continuation: null }
    return route.fulfill({ json: p.get('playlist')
      ? { ...head, tabs: [], sorts: [], title: 'Best of', videos: [video('strangerPL1', 'In the playlist')], playlists: [] }
      : p.get('tab') === 'playlists'
        ? { ...head, sorts: [], videos: [], playlists: [{ youtube_id: 'PLbest', title: 'Best of', thumbnail_url: '', video_count: 3 }] }
        : { ...head, videos: [video('stranger001', `Ordered by ${p.get('sort')}`)], playlists: [] } })
  })

  await page.goto(`/channel/${id}`)
  await expect(page.getByRole('link', { name: 'Ordered by latest', exact: true }).first()).toBeVisible()
  // The feed's own controls are away: there's nothing here for them to filter.
  await expect(page.getByText('Topics', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Popular' }).click()
  await expect(page.getByRole('link', { name: 'Ordered by popular', exact: true }).first()).toBeVisible()
  await expect(page).toHaveURL(/order=popular/)

  await page.getByRole('tab', { name: 'Playlists' }).click()
  await page.getByRole('button', { name: /Best of/ }).click()
  await expect(page.getByRole('link', { name: 'In the playlist', exact: true }).first()).toBeVisible()
  await page.reload()
  await expect(page.getByRole('link', { name: 'In the playlist', exact: true }).first()).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('button', { name: /Best of/ })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('link', { name: 'Ordered by popular', exact: true }).first()).toBeVisible()
})
