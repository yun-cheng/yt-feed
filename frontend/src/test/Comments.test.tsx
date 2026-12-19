/**
 * The comments tab, whose whole design is about NOT fetching.
 *
 * The first two tests are the feature's actual contract — a comment fetch takes
 * a couple of seconds of somebody's bandwidth, so it happens when asked for and
 * at no other moment. Everything after that is the tab behaving once open.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Comments, { CommentList, useComments, type Sort } from '../components/Comments'
import VideoPanel from '../components/VideoPanel'
import { setTranslateSetting } from '../lib/i18n'

function comment(over: Record<string, unknown> = {}) {
  return {
    id: 'c1', text: 'nice one', author: '@fan', author_id: 'UC9',
    author_thumbnail: '', author_is_uploader: false, author_is_verified: false,
    is_pinned: false, hearted: false, like_count: 0,
    timestamp: 1_700_000_000, time_text: '2 days ago', replies: [],
    ...over,
  }
}

function payload(over: Record<string, unknown> = {}) {
  return {
    disabled: false, fetched: 1, capped: false, has_replies: false,
    threads: [comment()], ...over,
  }
}

let calls: string[]

/** The watch page's two tabs, as far as the comments can tell: which one is
 * showing and which sort its menu picked, both reset by a new video. */
function Tabs({ videoId, onSeek = vi.fn() }: {
  videoId: string
  onSeek?: (s: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [sort, setSort] = useState<Sort>('top')
  useEffect(() => { setOpen(false); setSort('top') }, [videoId])
  const feed = useComments(videoId, sort, open)
  return (
    <>
      <button onClick={() => setOpen(false)}>Info</button>
      <button onClick={() => setOpen(true)}>Comments</button>
      <button onClick={() => setSort('new')}>Newest</button>
      <Comments videoId={videoId} feed={feed} open={open} sort={sort} onSeek={onSeek} />
    </>
  )
}

/** The tab plus the panel over the player on its Comments tab, sharing one
 * feed the way the watch page does. */
function TabAndOverlay({ videoId }: { videoId: string }) {
  const [open, setOpen] = useState(false)
  const [onVideo, setOnVideo] = useState(false)
  const [side, setSide] = useState<'left' | 'right'>('right')
  const feed = useComments(videoId, 'top', open || onVideo)
  return (
    <>
      <button onClick={() => setOpen(true)}>Comments</button>
      <button onClick={() => setOnVideo(true)}>On the video</button>
      <div data-testid="tab"><Comments videoId={videoId} feed={feed} open={open} sort="top" onSeek={vi.fn()} /></div>
      {onVideo && (
        <VideoPanel
          open tabs={[{ key: 'info', label: 'Info & Comments', icon: null }]} tab="info" onTab={vi.fn()}
          onClose={() => setOnVideo(false)} bottom="0px" width="20rem"
          side={side} onSwapSide={() => setSide((v) => (v === 'right' ? 'left' : 'right'))}
        >
          <CommentList videoId={videoId} feed={feed} sort="top" onSeek={vi.fn()} compact />
        </VideoPanel>
      )}
    </>
  )
}

function serve(body: Record<string, unknown> | ((url: string) => Record<string, unknown>)) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    return {
      ok: true, status: 200,
      json: async () => (typeof body === 'function' ? body(url) : body),
    } as Response
  }))
}

beforeEach(() => { calls = [] })
afterEach(() => { vi.unstubAllGlobals() })

describe('Comments', () => {
  it('fetches nothing until the tab is opened', () => {
    serve(payload())
    render(<Tabs videoId="v1" />)
    expect(calls).toEqual([])
  })

  it('opening the tab fetches the comments, then their replies', async () => {
    serve((url) => payload({ has_replies: url.includes('replies=1') }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await screen.findByText('nice one')
    expect(calls[0]).toBe('/api/feed/comments/v1?sort=top')

    // The second walk follows on its own — the replies are part of the one ask,
    // not a second thing to click.
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]).toBe('/api/feed/comments/v1?sort=top&replies=1')
  })

  it('coming back to the tab reads what is already in hand', async () => {
    serve((url) => payload({ has_replies: url.includes('replies=1') }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await waitFor(() => expect(calls).toHaveLength(2))

    fireEvent.click(screen.getByRole('button', { name: 'Info' }))
    expect(screen.queryByText('nice one')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await screen.findByText('nice one')
    expect(calls).toHaveLength(2)
  })

  it('the panel on the video and the tab share one fetch', async () => {
    serve((url) => payload({ has_replies: url.includes('replies=1') }))
    render(<TabAndOverlay videoId="v1" />)
    expect(calls).toEqual([])

    // Opening the panel on its Comments tab is an ask of its own…
    fireEvent.click(screen.getByRole('button', { name: 'On the video' }))
    const overlay = await screen.findByRole('complementary', { name: 'Panel on the video' })
    expect(await within(overlay).findByText('nice one')).toBeInTheDocument()
    await waitFor(() => expect(calls).toHaveLength(2))

    // …and the tab opened after it reads what the panel already fetched.
    fireEvent.click(screen.getAllByRole('button', { name: 'Comments' })[0])
    expect(within(screen.getByTestId('tab')).getByText('nice one')).toBeInTheDocument()
    expect(calls).toHaveLength(2)

    // The side button says where it would go, and goes there.
    fireEvent.click(within(overlay).getByRole('button', { name: 'Move to the left' }))
    expect(overlay).toHaveClass('left-0')
    expect(within(overlay).getByRole('button', { name: 'Move to the right' })).toBeInTheDocument()

    fireEvent.click(within(overlay).getByRole('button', { name: 'Hide the panel' }))
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })

  it('skips the replies walk when there is nothing to deepen', async () => {
    serve(payload({ fetched: 0, threads: [] }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await screen.findByText(/no comments yet/i)
    await waitFor(() => expect(calls).toHaveLength(1))
  })

  it('keeps the comments readable when the replies walk fails', async () => {
    /* The comments are already on screen. Nothing was promised about replies,
     * so there's nothing to apologise for. */
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('replies=1')) throw new Error('offline')
      return { ok: true, status: 200, json: async () => payload() } as Response
    }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(screen.getByText('nice one')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument()
  })

  it('starts closed again on a new video, without fetching', async () => {
    serve(payload())
    const { rerender } = render(<Tabs videoId="v1" />)
    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await screen.findByText('nice one')

    rerender(<Tabs videoId="v2" />)
    await waitFor(() => expect(screen.queryByText('nice one')).not.toBeInTheDocument())
    // No further calls: a remembered "open" would have fetched for this video,
    // and for every video after it.
    const settled = calls.length
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toHaveLength(settled)
  })

  it('turns a timestamp in a comment into a seek', async () => {
    const onSeek = vi.fn()
    serve(payload({ threads: [comment({ text: 'the good bit is at 1:23' })] }))
    render(<Tabs videoId="v1" onSeek={onSeek} />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    fireEvent.click(await screen.findByRole('button', { name: '1:23' }))
    expect(onSeek).toHaveBeenCalledWith(83)
  })

  it('says when comments are switched off rather than showing an empty list', async () => {
    serve(payload({ disabled: true, fetched: 0, threads: [] }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    expect(await screen.findByText(/turned off/i)).toBeInTheDocument()
  })

  it('distinguishes an empty section from a switched-off one', async () => {
    serve(payload({ fetched: 0, threads: [] }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    expect(await screen.findByText(/no comments yet/i)).toBeInTheDocument()
  })

  it('changes sort in one request, keeping the replies already paid for', async () => {
    serve((url) => payload({ has_replies: url.includes('replies=1') }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await waitFor(() => expect(calls).toHaveLength(2))

    fireEvent.click(screen.getByRole('button', { name: 'Newest' }))
    await waitFor(() => expect(calls).toHaveLength(3))
    // Having waited once for replies, switching sort must not throw them away —
    // and must not walk twice again to get them back.
    expect(calls[2]).toBe('/api/feed/comments/v1?sort=new&replies=1')
  })

  it('takes a sort picked before opening as the order to fetch in', async () => {
    serve(payload())
    render(<Tabs videoId="v1" />)

    // Nothing on screen to re-read, so picking a sort fetches nothing yet.
    fireEvent.click(screen.getByRole('button', { name: 'Newest' }))
    expect(calls).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await screen.findByText('nice one')
    expect(calls[0]).toBe('/api/feed/comments/v1?sort=new')
  })

  it('folds the replies in when they arrive, without opening any thread', async () => {
    serve((url) => payload({
      has_replies: url.includes('replies=1'),
      threads: [comment({ replies: url.includes('replies=1') ? [comment({ id: 'r1', text: 'agreed' })] : [] })],
    }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    await screen.findByText('nice one')

    // The count appears on its own; the replies stay folded until asked for.
    fireEvent.click(await screen.findByRole('button', { name: /1 reply/ }))
    expect(await screen.findByText('agreed')).toBeInTheDocument()
  })

  it('nests a chain of replies, under one count and one toggle', async () => {
    /* Replies chain — A answers B answers C — and YouTube draws each level a
     * step in, so this does too. The count is every reply beneath the comment,
     * not just the direct ones: that's what "2 replies" means to someone
     * deciding whether to open it. Below the top there's no toggle of its own —
     * the thread is open, so its shape is simply shown. */
    serve(payload({
      has_replies: true,
      threads: [comment({
        text: 'the claim',
        replies: [comment({
          id: 'r1', text: 'answering the claim',
          replies: [comment({ id: 'r2', text: '@someone answering the answer' })],
        })],
      })],
    }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    // Two replies, not "1 reply" with the second uncounted a level down.
    fireEvent.click(await screen.findByRole('button', { name: /2 replies/ }))

    const deep = await screen.findByText('answering the answer', { exact: false })
    const mid = screen.getByText('answering the claim')
    // Drawn one step further in than the reply it answers.
    expect(mid.compareDocumentPosition(deep) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(deep.closest('div.border-l')).not.toBe(mid.closest('div.border-l'))
    // One toggle in the whole panel: the nested reply doesn't bring its own.
    expect(screen.queryByRole('button', { name: /1 reply/ })).not.toBeInTheDocument()
  })

  it('offers a retry when the fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    expect(await screen.findByRole('button', { name: /try again/i })).toBeInTheDocument()
  })

  it('says a capped list is the top of the section, not all of it', async () => {
    serve(payload({ capped: true }))
    render(<Tabs videoId="v1" />)

    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
    expect(await screen.findByText(/doesn't page through the rest/i)).toBeInTheDocument()
  })
})

describe('translating a comment', () => {
  // The comments, and a translator that answers — or fails — per request.
  function serveWithTranslator(text: string, answer: (body: { text: string; target: string; video_id: string }) => Response) {
    const asked: { text: string; target: string; video_id: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(url)
      if (url === '/api/feed/comments-translate') {
        const body = JSON.parse(String(init?.body))
        asked.push(body)
        return answer(body)
      }
      return { ok: true, status: 200, json: async () => payload({ threads: [comment({ text })] }) } as Response
    }))
    return asked
  }
  const ok = (text: string) => ({ ok: true, status: 200, json: async () => ({ text }) }) as Response

  async function open() {
    render(<Tabs videoId="v1" />)
    fireEvent.click(screen.getByRole('button', { name: /comments/i }))
  }

  it('is not offered on a comment already in the app’s language', async () => {
    serveWithTranslator('nice one', () => ok(''))
    await open()
    await screen.findByText('nice one')
    expect(screen.queryByRole('button', { name: 'Translate' })).not.toBeInTheDocument()
  })

  it('translates on the press, into the app’s language, and toggles back', async () => {
    const asked = serveWithTranslator('這部影片太好看了', () => ok('This video is great'))
    await open()
    await screen.findByText('這部影片太好看了')
    expect(asked).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Translate' }))
    expect(await screen.findByText('This video is great')).toBeInTheDocument()
    expect(asked).toEqual([{ text: '這部影片太好看了', target: 'en', video_id: 'v1' }])

    fireEvent.click(screen.getByRole('button', { name: 'Show original' }))
    expect(screen.getByText('這部影片太好看了')).toBeInTheDocument()
    // Back again without asking twice.
    fireEvent.click(screen.getByRole('button', { name: 'Translate' }))
    expect(screen.getByText('This video is great')).toBeInTheDocument()
    expect(asked).toHaveLength(1)
  })

  it('says so under the comment when it fails, and can be tried again', async () => {
    let fail = true
    serveWithTranslator('とても良い動画', () =>
      fail ? ({ ok: false, status: 502, json: async () => ({}) }) as Response : ok('A very good video'))
    await open()
    await screen.findByText('とても良い動画')
    fireEvent.click(screen.getByRole('button', { name: 'Translate' }))
    const retry = await screen.findByRole('button', { name: "Couldn't translate — try again" })
    fail = false
    fireEvent.click(retry)
    expect(await screen.findByText('A very good video')).toBeInTheDocument()
  })

  it('translates into the language Settings names for comments', async () => {
    setTranslateSetting('ja')
    try {
      const asked = serveWithTranslator('great video', () => ok('素晴らしい動画'))
      await open()
      await screen.findByText('great video')
      fireEvent.click(screen.getByRole('button', { name: 'Translate' }))
      expect(await screen.findByText('素晴らしい動画')).toBeInTheDocument()
      expect(asked[0].target).toBe('ja')
    } finally {
      setTranslateSetting('')
    }
  })

  it('translates visible comments only, then translates replies on demand when expanded', async () => {
    const batchCalls: { items: { id: string }[] }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(url)
      if (url === '/api/feed/comments-translate-batch') {
        const body = JSON.parse(String(init?.body))
        batchCalls.push(body)
        const map: Record<string, string> = { c1: 'Great video', c2: 'Love this', r1: 'Hidden reply translated' }
        const translations: Record<string, string> = {}
        for (const it of body.items) translations[it.id] = map[it.id] ?? ''
        return { ok: true, status: 200, json: async () => ({ translations }) } as Response
      }
      return {
        ok: true, status: 200,
        json: async () => payload({
          has_replies: true,
          threads: [
            comment({ id: 'c1', text: '這部影片很棒', replies: [comment({ id: 'r1', text: '我也覺得很讚' })] }),
            comment({ id: 'c2', text: 'とても良い' }),
            comment({ id: 'c3', text: 'already english' }),
          ],
        }),
      } as Response
    }))

    await open()
    await screen.findByText('這部影片很棒')
    fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
    expect(await screen.findByText('Great video')).toBeInTheDocument()
    expect(screen.getByText('Love this')).toBeInTheDocument()
    // Collapsed reply r1 was NOT sent for translation.
    expect(batchCalls).toHaveLength(1)
    expect(batchCalls[0].items.map((i) => i.id)).toEqual(['c1', 'c2'])

    // Expanding replies while Translate all is on translates r1 on demand.
    fireEvent.click(screen.getByRole('button', { name: /1 reply/i }))
    expect(await screen.findByText('Hidden reply translated')).toBeInTheDocument()
    expect(batchCalls).toHaveLength(2)
    expect(batchCalls[1].items.map((i) => i.id)).toEqual(['r1'])

    fireEvent.click(screen.getByRole('button', { name: 'Show all original' }))
    expect(screen.getByText('這部影片很棒')).toBeInTheDocument()
    expect(screen.getByText('我也覺得很讚')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Translate all' }))
    expect(screen.getByText('Great video')).toBeInTheDocument()
    expect(screen.getByText('Hidden reply translated')).toBeInTheDocument()
    expect(batchCalls).toHaveLength(2)
  })
})

describe('Comments — background prefetch', () => {
  function PrefetchTabs({ videoId, prefetch }: { videoId: string; prefetch: boolean }) {
    const [open, setOpen] = useState(false)
    const feed = useComments(videoId, 'top', open, prefetch)
    return (
      <>
        <button onClick={() => setOpen(true)}>Comments</button>
        <Comments videoId={videoId} feed={feed} open={open} sort="top" onSeek={vi.fn()} />
      </>
    )
  }

  it('prefetches top-level comments only after settling, then fetches replies on open', async () => {
    vi.useFakeTimers()
    try {
      serve((url) => payload({ has_replies: url.includes('replies=1') }))
      render(<PrefetchTabs videoId="v1" prefetch />)
      expect(calls).toEqual([])

      await vi.advanceTimersByTimeAsync(1600)
      expect(calls).toEqual(['/api/feed/comments/v1?sort=top'])

      fireEvent.click(screen.getByRole('button', { name: 'Comments' }))
      // Top-level comments render immediately, and opening triggers the replies walk.
      expect(screen.getByText('nice one')).toBeInTheDocument()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual([
        '/api/feed/comments/v1?sort=top',
        '/api/feed/comments/v1?sort=top&replies=1',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('switches sort via the side-panel sort control', async () => {
    serve((url) => payload({
      has_replies: true,
      threads: [comment({ id: url.includes('sort=new') ? 'n1' : 't1', text: url.includes('sort=new') ? 'newest comment' : 'top comment' })],
    }))
    function PanelComments() {
      const [sort, setSort] = useState<'top' | 'new'>('top')
      const feed = useComments('v1', sort, true)
      return <CommentList videoId="v1" feed={feed} sort={sort} onSortChange={setSort} onSeek={vi.fn()} compact />
    }
    render(<PanelComments />)
    expect(await screen.findByText('top comment')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Sort comments' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Newest' }))
    expect(await screen.findByText('newest comment')).toBeInTheDocument()
  })
})
