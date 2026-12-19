import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import YouTubeHomePage from '../components/YouTubeHomePage'
import type { VideoItem } from '../App'

type Reply = {
  ok: boolean
  count?: number
  synced_at?: string
  error?: string
}
type MsgListener = (msg: unknown, sender: unknown, respond: (r: Reply) => void) => boolean | void
type AlarmListener = (alarm: { name: string }) => void

function makeYouTubeHomeHtml({ loggedIn = true, continuation = '' } = {}) {
  const initialData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            content: {
              richGridRenderer: {
                contents: [
                  {
                    richItemRenderer: {
                      content: {
                        adSlotRenderer: {
                          videoRenderer: { videoId: 'advideo1111', title: { simpleText: 'Sponsored Ad' } },
                        },
                      },
                    },
                  },
                  {
                    richItemRenderer: {
                      content: {
                        videoRenderer: {
                          videoId: 'aaaaaaaaaaa',
                          title: { runs: [{ text: 'First Home Video' }] },
                          ownerText: {
                            runs: [{
                              text: 'Channel Alpha',
                              navigationEndpoint: { browseEndpoint: { browseId: 'UCalpha111' } },
                            }],
                          },
                          channelThumbnailSupportedRenderers: {
                            channelThumbnailWithLinkRenderer: {
                              thumbnail: { thumbnails: [{ url: 'https://img/chan-a.jpg' }] },
                            },
                          },
                          thumbnail: { thumbnails: [{ url: 'https://img/vid-a.jpg' }] },
                          lengthText: { simpleText: '12:34' },
                        },
                      },
                    },
                  },
                  {
                    richItemRenderer: {
                      content: {
                        lockupViewModel: {
                          contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
                          contentId: 'PLmix123456',
                        },
                      },
                    },
                  },
                  {
                    richItemRenderer: {
                      content: {
                        lockupViewModel: {
                          contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
                          contentId: 'bbbbbbbbbbb',
                          metadata: {
                            lockupMetadataViewModel: {
                              title: { content: 'Lockup Home Video' },
                              metadata: {
                                contentMetadataViewModel: {
                                  metadataRows: [{
                                    metadataParts: [{
                                      text: { content: 'Channel Beta' },
                                      navigationEndpoint: { browseEndpoint: { browseId: 'UCbeta222' } },
                                    }],
                                  }],
                                },
                              },
                            },
                          },
                          contentImage: {
                            thumbnailViewModel: {
                              image: { sources: [{ url: 'https://img/vid-b.jpg' }] },
                              overlays: [{ thumbnailBadgeViewModel: { text: '1:05:00' } }],
                            },
                          },
                        },
                      },
                    },
                  },
                  {
                    richSectionRenderer: {
                      content: {
                        richShelfRenderer: {
                          contents: [{
                            richItemRenderer: {
                              content: {
                                shortsLockupViewModel: {
                                  onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'ccccccccccc' } } },
                                  overlayMetadata: { primaryText: { content: 'A Home Short' } },
                                  thumbnail: { sources: [{ url: 'https://img/short-c.jpg' }] },
                                },
                              },
                            },
                          }],
                        },
                      },
                    },
                  },
                  ...(continuation ? [{
                    continuationItemRenderer: {
                      continuationEndpoint: { continuationCommand: { token: continuation } },
                    },
                  }] : []),
                ],
              },
            },
          },
        }],
      },
    },
  }

  return `<!doctype html><script>ytcfg.set({"LOGGED_IN":${loggedIn},"SESSION_INDEX":"1","DELEGATED_SESSION_ID":"brand-99","INNERTUBE_API_KEY":"key123","INNERTUBE_CLIENT_VERSION":"2.2026","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB","clientVersion":"2.2026"}}});</script><script>var ytInitialData = ${JSON.stringify(initialData)};</script>`
}

async function loadHomeWorker({
  ytHtml = makeYouTubeHomeHtml(),
  continuationItems = [] as unknown[],
  pendingRefresh = false,
  staleMacApp = false,
  devMacPending = false,
} = {}) {
  vi.resetModules()
  let msgListener: MsgListener | null = null
  let alarmListener: AlarmListener | null = null
  const storageState: Record<string, unknown> = {
    config: { origin: 'http://localhost:5173', apiKey: 'test-key', interceptVideos: true },
  }
  const postedPayloads: Array<{ url: string; auth: string | null; body: { videos: Array<Record<string, unknown>> } }> = []
  const errorPayloads: Array<{ url: string; error: string }> = []
  const browseHeaders: Array<Headers> = []
  const updateSessionRules = vi.fn(async () => {})

  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storageState[key] }),
        set: async (obj: Record<string, unknown>) => { Object.assign(storageState, obj) },
        remove: async () => {},
      },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} },
    },
    runtime: {
      id: 'test-ext-id',
      onMessage: { addListener: (fn: MsgListener) => { msgListener = fn } },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
    },
    cookies: {
      get: async ({ name }: { name: string }) => (
        name === 'SAPISID' ? { value: 'fake-sapisid' } : null
      ),
    },
    declarativeNetRequest: {
      updateSessionRules,
    },
    action: {
      onClicked: { addListener: () => {} },
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    alarms: {
      create: vi.fn(),
      onAlarm: { addListener: (fn: AlarmListener) => { alarmListener = fn } },
    },
    webNavigation: {
      onBeforeNavigate: { addListener: () => {} },
      onHistoryStateUpdated: { addListener: () => {} },
      onCompleted: { addListener: () => {} },
    },
    tabs: { onRemoved: { addListener: () => {} } },
  })

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'https://www.youtube.com/') {
      return new Response(ytHtml, { status: 200 })
    }
    if (url.startsWith('https://www.youtube.com/youtubei/v1/browse')) {
      browseHeaders.push(new Headers(init?.headers))
      return new Response(JSON.stringify({
        onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems } }],
      }), { status: 200 })
    }
    if (url === 'http://localhost:47800/api/health') {
      if (staleMacApp) return new Response(JSON.stringify({ status: 'ok', desktop: true }))
      throw new TypeError('Failed to fetch')
    }
    if (url.startsWith('http://localhost:47800/api/youtube-home')) {
      return new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 })
    }
    if (url === 'http://localhost:47820/api/health') {
      if (devMacPending) return new Response(JSON.stringify({ status: 'ok', desktop: true }))
      throw new TypeError('Failed to fetch')
    }
    if (url === 'http://localhost:47820/api/youtube-home/refresh-status') {
      return new Response(JSON.stringify({ pending: devMacPending }))
    }
    if (url === 'http://localhost:47820/api/youtube-home' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      postedPayloads.push({
        url,
        auth: new Headers(init.headers).get('Authorization'),
        body,
      })
      return new Response(JSON.stringify({ count: body.videos.length, synced_at: '2026-12-18T08:00:00' }))
    }
    if (url.endsWith('/api/youtube-home/sync-error') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      errorPayloads.push({ url, error: body.error })
      return new Response(JSON.stringify({ status: 'ok' }))
    }
    if (url === 'http://localhost:5173/api/health') {
      return new Response(JSON.stringify({ status: 'ok', desktop: false }))
    }
    if (url === 'http://localhost:5173/api/youtube-home/refresh-status') {
      return new Response(JSON.stringify({ pending: pendingRefresh }))
    }
    if (url === 'http://localhost:5173/api/youtube-home' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      postedPayloads.push({
        url,
        auth: new Headers(init.headers).get('Authorization'),
        body,
      })
      return new Response(JSON.stringify({ count: body.videos.length, synced_at: '2026-12-18T08:00:00' }))
    }
    return new Response('[]', { status: 200 })
  }))

  // @ts-expect-error -- untyped side-effect import
  await import('../../../extension/background.js')
  const ask = (msg: unknown) => new Promise<Reply>((resolve) => msgListener!(msg, {}, resolve))
  const triggerAlarm = (name: string) => alarmListener!({ name })
  const flush = () => new Promise((r) => setTimeout(r, 30))
  return { ask, triggerAlarm, flush, postedPayloads, errorPayloads, updateSessionRules, browseHeaders }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('extension YouTube Home sync', () => {
  it('extracts videos and Shorts, skips ads and playlists, follows continuations, and posts to YT Feed', async () => {
    const { ask, postedPayloads, updateSessionRules, browseHeaders } = await loadHomeWorker({
      ytHtml: makeYouTubeHomeHtml({ continuation: 'tok-page-2' }),
      continuationItems: [{
        richItemRenderer: {
          content: {
            videoRenderer: {
              videoId: 'ddddddddddd',
              title: { simpleText: 'Page Two Video' },
              ownerText: { runs: [{ text: 'Channel Delta', navigationEndpoint: { browseEndpoint: { browseId: 'UCdelta444' } } }] },
              thumbnail: { thumbnails: [{ url: 'https://img/vid-d.jpg' }] },
              lengthText: { simpleText: '4:20' },
            },
          },
        },
      }],
    })

    const reply = await ask({ type: 'sync-youtube-home', origin: 'http://localhost:5173' })
    expect(reply.ok).toBe(true)
    expect(reply.count).toBe(4)
    expect(updateSessionRules).toHaveBeenCalledWith(expect.objectContaining({
      removeRuleIds: expect.arrayContaining([9001, 9002, 9003]),
      addRules: expect.arrayContaining([
        expect.objectContaining({
          id: 9001,
          condition: expect.objectContaining({
            urlFilter: 'https://www.youtube.com/youtubei/v1/browse*',
            initiatorDomains: ['test-ext-id'],
          }),
        }),
        expect.objectContaining({
          id: 9002,
          condition: expect.objectContaining({
            urlFilter: 'https://www.youtube.com/api/stats/*',
            initiatorDomains: ['test-ext-id'],
          }),
        }),
        expect.objectContaining({
          id: 9003,
          condition: expect.objectContaining({
            urlFilter: 'https://www.youtube.com/youtubei/v1/like/*',
            initiatorDomains: ['test-ext-id'],
          }),
        }),
      ]),
    }))
    expect(browseHeaders).toHaveLength(1)
    expect(browseHeaders[0].get('Authorization')).toMatch(/^SAPISIDHASH \d+_[0-9a-f]{40}$/)
    expect(browseHeaders[0].get('X-Goog-AuthUser')).toBe('1')
    expect(browseHeaders[0].get('X-Goog-PageId')).toBe('brand-99')
    expect(postedPayloads).toHaveLength(1)
    expect(postedPayloads[0].auth).toBe('Bearer test-key')

    const vids = postedPayloads[0].body.videos
    expect(vids.map((v) => v.youtube_id)).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd'])
    expect(vids[0]).toMatchObject({
      title: 'First Home Video',
      channel_id: 'UCalpha111',
      channel_name: 'Channel Alpha',
      channel_thumbnail: 'https://img/chan-a.jpg',
      duration_seconds: 754,
      is_short: false,
    })
    expect(vids[1]).toMatchObject({
      title: 'Lockup Home Video',
      channel_id: 'UCbeta222',
      channel_name: 'Channel Beta',
      duration_seconds: 3900,
      is_short: false,
    })
    expect(vids[2]).toMatchObject({
      title: 'A Home Short',
      is_short: true,
    })
    expect(vids[3]).toMatchObject({
      title: 'Page Two Video',
      duration_seconds: 260,
    })
  })

  it('refuses to overwrite the feed when signed out of YouTube', async () => {
    const { ask, postedPayloads } = await loadHomeWorker({
      ytHtml: makeYouTubeHomeHtml({ loggedIn: false }),
    })
    const reply = await ask({ type: 'sync-youtube-home', origin: 'http://localhost:5173' })
    expect(reply.ok).toBe(false)
    expect(reply.error).toMatch(/Sign in to YouTube/i)
    expect(postedPayloads).toHaveLength(0)
  })

  it('syncs automatically when the poll alarm sees a pending refresh request', async () => {
    const { triggerAlarm, flush, postedPayloads } = await loadHomeWorker({
      pendingRefresh: true,
    })
    triggerAlarm('yt-home-poll')
    await flush()
    expect(postedPayloads).toHaveLength(1)
    expect(postedPayloads[0].body.videos.map((v) => v.youtube_id)).toEqual([
      'aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc',
    ])
  })

  it('syncs into the dev Mac app and web app even when an older installed Mac app returns 404', async () => {
    const { triggerAlarm, flush, postedPayloads } = await loadHomeWorker({
      staleMacApp: true,
      devMacPending: true,
    })
    triggerAlarm('yt-home-poll')
    await flush()
    expect(postedPayloads.map((p) => p.url).sort()).toEqual([
      'http://localhost:47820/api/youtube-home',
      'http://localhost:5173/api/youtube-home',
    ])
  })

  it('reports signed-out sync errors back to the waiting app', async () => {
    const { triggerAlarm, flush, errorPayloads } = await loadHomeWorker({
      ytHtml: makeYouTubeHomeHtml({ loggedIn: false }),
      devMacPending: true,
    })
    triggerAlarm('yt-home-poll')
    await flush()
    expect(errorPayloads).toEqual([
      {
        url: 'http://localhost:47820/api/youtube-home/sync-error',
        error: 'Sign in to YouTube in Chrome to sync YouTube Home.',
      },
    ])
  })
})

describe('YouTubeHomePage', () => {
  const sampleVideo: VideoItem = {
    youtube_id: 'aaaaaaaaaaa',
    title: 'Recommended Talk',
    channel_id: 'UC123',
    channel_name: 'Creator',
    thumbnail_url: 'https://img/a.jpg',
    published_at: '2026-12-17T00:00:00',
    view_count: 15000,
    like_count: 900,
    duration_seconds: 600,
    score: 50,
  }

  const baseProps = {
    videos: [] as VideoItem[],
    totalCount: 0,
    syncedAt: null as string | null,
    syncing: false,
    waitingForExtension: false,
    error: null as string | null,
    onRefresh: vi.fn(),
    sort: 'recent',
    onChannelClick: vi.fn(),
    watchLaterIds: new Set<string>(),
    onToggleWatchLater: vi.fn(),
    onDownload: vi.fn(),
    downloadIds: new Set<string>(),
  }

  it('shows empty state with Sync now button before first sync', () => {
    const onRefresh = vi.fn()
    render(<YouTubeHomePage {...baseProps} onRefresh={onRefresh} />)
    expect(screen.getByText('No YouTube Home feed synced yet.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('renders synced videos and a Refresh button', () => {
    const onRefresh = vi.fn()
    render(
      <YouTubeHomePage
        {...baseProps}
        videos={[sampleVideo]}
        totalCount={1}
        syncedAt={new Date().toISOString()}
        onRefresh={onRefresh}
      />,
    )
    expect(screen.getByText('Recommended Talk')).toBeInTheDocument()
    expect(screen.getByText(/Synced /i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('shows sync error in an alert region', () => {
    render(
      <YouTubeHomePage
        {...baseProps}
        videos={[sampleVideo]}
        totalCount={1}
        error="Sign in to YouTube in Chrome"
      />,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Sign in to YouTube in Chrome')
  })
})
