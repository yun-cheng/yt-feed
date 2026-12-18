import { render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ApiUsage, { type UsageResponse } from '../components/ApiUsage'

const sample: UsageResponse = {
  youtube: {
    daily_limit: 10000,
    archive_cap: 2500,
    essential_reserve: 1000,
    quota_day: '2026-12-18',
    resets_at: '2026-12-19T08:00:00+00:00',
    source: 'own',
    today: {
      units: 200,
      archive_units: 50,
      percent_of_limit: 2.0,
      breakdown: [
        { category: 'feed_refresh', units: 120, percent: 60.0 },
        { category: 'archive', units: 50, percent: 25.0 },
        { category: 'youtube_home', units: 30, percent: 15.0 },
      ],
    },
    last_7_days: {
      units: 700,
      breakdown: [
        { category: 'feed_refresh', units: 490, percent: 70.0 },
        { category: 'search', units: 210, percent: 30.0 },
      ],
      days: [
        { day: '2026-12-12', units: 100, archive_units: 0 },
        { day: '2026-12-13', units: 100, archive_units: 0 },
        { day: '2026-12-14', units: 100, archive_units: 0 },
        { day: '2026-12-15', units: 50, archive_units: 0 },
        { day: '2026-12-16', units: 50, archive_units: 0 },
        { day: '2026-12-17', units: 100, archive_units: 0 },
        { day: '2026-12-18', units: 200, archive_units: 50 },
      ],
    },
  },
  ai: {
    usage_day: '2026-12-18',
    source: 'own',
    shared: null,
    openrouter: { usage_usd: 1.25, limit_usd: 10.0, usage_daily_usd: 0.05 },
    today: {
      calls: 10,
      prompt_tokens: 6000,
      completion_tokens: 2000,
      total_tokens: 8000,
      cost_usd: 0.004,
      breakdown: [
        { feature: 'captions', calls: 7, prompt_tokens: 4500, completion_tokens: 1500, total_tokens: 6000, cost_usd: 0.003, percent: 75.0 },
        { feature: 'summaries', calls: 3, prompt_tokens: 1500, completion_tokens: 500, total_tokens: 2000, cost_usd: 0.001, percent: 25.0 },
      ],
    },
    last_7_days: {
      calls: 25,
      prompt_tokens: 18000,
      completion_tokens: 6000,
      total_tokens: 24000,
      cost_usd: 0.012,
      breakdown: [
        { feature: 'ask', calls: 10, prompt_tokens: 12000, completion_tokens: 4000, total_tokens: 16000, cost_usd: 0.008, percent: 66.7 },
        { feature: 'captions', calls: 15, prompt_tokens: 6000, completion_tokens: 2000, total_tokens: 8000, cost_usd: 0.004, percent: 33.3 },
      ],
      days: [
        { day: '2026-12-12', calls: 0, total_tokens: 0, cost_usd: 0 },
        { day: '2026-12-13', calls: 5, total_tokens: 4000, cost_usd: 0.002 },
        { day: '2026-12-14', calls: 5, total_tokens: 4000, cost_usd: 0.002 },
        { day: '2026-12-15', calls: 0, total_tokens: 0, cost_usd: 0 },
        { day: '2026-12-16', calls: 0, total_tokens: 0, cost_usd: 0 },
        { day: '2026-12-17', calls: 5, total_tokens: 8000, cost_usd: 0.004 },
        { day: '2026-12-18', calls: 10, total_tokens: 8000, cost_usd: 0.004 },
      ],
    },
  },
}

afterEach(() => { vi.unstubAllGlobals() })

describe('ApiUsage', () => {
  it('shows today YouTube and AI usage with percentage breakdowns and switches to 7-day view', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(sample))))

    render(<ApiUsage />)

    expect(await screen.findByText('YouTube Data API')).toBeTruthy()
    expect(screen.getByText('200')).toBeTruthy()
    expect(screen.getByText('Feed & video stats')).toBeTruthy()
    expect(screen.getByText('60.0%')).toBeTruthy()
    expect(screen.getByText('YouTube Home sync')).toBeTruthy()
    expect(screen.getByText('15.0%')).toBeTruthy()

    expect(screen.getByText('AI (OpenRouter)')).toBeTruthy()
    expect(screen.getByText('$1.25 of $10.00 used')).toBeTruthy()
    expect(screen.getByText('Caption translation')).toBeTruthy()
    expect(screen.getByText('75.0%')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }))
    expect(screen.getByText('700')).toBeTruthy()
    expect(screen.getByText('YouTube search')).toBeTruthy()
    expect(screen.getByText('30.0%')).toBeTruthy()
    expect(screen.getByText('Ask AI')).toBeTruthy()
    expect(screen.getByText('66.7%')).toBeTruthy()
  })
})
