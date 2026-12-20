import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import DownloadsPage from '../components/DownloadsPage'
import type { DownloadItem } from '../App'

const makeDownload = (id: string, title = 'Offline Video'): DownloadItem => ({
  youtube_id: id,
  title,
  channel_id: 'ch1',
  channel_name: 'Channel One',
  thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  published_at: new Date().toISOString(),
  view_count: 100,
  like_count: 10,
  duration_seconds: 120,
  score: 1,
  status: 'ready',
  error: '',
  filesize: 1024,
  created_at: new Date().toISOString(),
})

let createObjectURLSpy: ReturnType<typeof vi.spyOn>
let revokeObjectURLSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  let seq = 0
  createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++seq}`)
  revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('DownloadsPage — blob URL and fetch lifecycle', () => {
  it('aborts in-flight blob fetches on unmount and does not leak blob URLs', async () => {
    let signal: AbortSignal | undefined
    let resolveBlob: ((b: Blob) => void) | undefined

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/downloads/d1/file')) {
        signal = init?.signal ?? undefined
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: () => new Promise<Blob>((resolve) => { resolveBlob = resolve }),
          clone: () => ({ text: async () => '' }),
        } as unknown as Response)
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}), clone: () => ({ text: async () => '' }) } as unknown as Response)
    }))

    const { unmount } = render(
      <DownloadsPage downloads={[makeDownload('d1')]} totalCount={1} onDelete={vi.fn()} onRetry={vi.fn()} />,
    )

    fireEvent.mouseEnter(screen.getByRole('img', { name: 'Offline Video' }).closest('.relative')!)
    await waitFor(() => expect(signal).toBeDefined())
    expect(signal!.aborted).toBe(false)

    unmount()
    expect(signal!.aborted).toBe(true)

    // Even if r.blob() resolves after unmount, no Blob URL should be leaked.
    resolveBlob!(new Blob(['video']))
    await new Promise((r) => setTimeout(r, 10))
    expect(createObjectURLSpy).not.toHaveBeenCalled()
  })

  it('revokes a download blob URL when the download is removed from the list', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes('/api/downloads/d1/file')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: async () => new Blob(['video']),
          clone: () => ({ text: async () => '' }),
        } as unknown as Response)
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}), clone: () => ({ text: async () => '' }) } as unknown as Response)
    }))

    const { rerender } = render(
      <DownloadsPage downloads={[makeDownload('d1')]} totalCount={1} onDelete={vi.fn()} onRetry={vi.fn()} />,
    )

    fireEvent.mouseEnter(screen.getByRole('img', { name: 'Offline Video' }).closest('.relative')!)
    await waitFor(() => expect(createObjectURLSpy).toHaveBeenCalledOnce())

    rerender(
      <DownloadsPage downloads={[]} totalCount={0} onDelete={vi.fn()} onRetry={vi.fn()} />,
    )

    await waitFor(() => expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:test-1'))
  })
})
