import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '../lib/api'
import { t, tn } from '../lib/i18n'

type YouTubeBreakdownItem = {
  category: string
  units: number
  percent: number
}

type YouTubeDay = {
  day: string
  units: number
  archive_units: number
}

type AiBreakdownItem = {
  feature: string
  calls: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cost_usd: number
  percent: number
}

type AiDay = {
  day: string
  calls: number
  total_tokens: number
  cost_usd: number
}

export type UsageResponse = {
  youtube: {
    daily_limit: number
    archive_cap: number
    essential_reserve: number
    quota_day: string
    resets_at: string
    source: 'own' | 'shared' | 'none'
    today: {
      units: number
      archive_units: number
      percent_of_limit: number
      breakdown: YouTubeBreakdownItem[]
    }
    last_7_days: {
      units: number
      breakdown: YouTubeBreakdownItem[]
      days: YouTubeDay[]
    }
  }
  ai: {
    usage_day: string
    source: 'own' | 'shared' | 'none'
    shared: { spent_usd: number; cap_usd: number; allowed: boolean } | null
    openrouter: { usage_usd: number | null; limit_usd: number | null; usage_daily_usd: number | null } | null
    today: {
      calls: number
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      cost_usd: number
      breakdown: AiBreakdownItem[]
    }
    last_7_days: {
      calls: number
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      cost_usd: number
      breakdown: AiBreakdownItem[]
      days: AiDay[]
    }
  }
}

const YT_META: Record<string, { label: string; color: string }> = {
  feed_refresh: { label: 'Feed & video stats', color: '#10b981' },
  archive: { label: 'Channel history archive', color: '#3b82f6' },
  youtube_home: { label: 'YouTube Home sync', color: '#8b5cf6' },
  search: { label: 'YouTube search', color: '#f59e0b' },
  playlists: { label: 'Playlists', color: '#ec4899' },
  channels: { label: 'Channel info & avatars', color: '#06b6d4' },
  other: { label: 'Other', color: '#6b7280' },
}

const AI_META: Record<string, { label: string; color: string }> = {
  captions: { label: 'Caption translation', color: '#10b981' },
  summaries: { label: 'Video summaries', color: '#3b82f6' },
  ask: { label: 'Ask AI', color: '#8b5cf6' },
  comments: { label: 'Comment translation', color: '#f59e0b' },
  tagging: { label: 'Channel tagging', color: '#ec4899' },
  video_labels: { label: 'Video topics', color: '#06b6d4' },
  other: { label: 'Other', color: '#6b7280' },
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`
  return n.toLocaleString()
}

function formatUsd(n: number): string {
  if (n === 0) return '$0.00'
  if (n < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toFixed(2)}`
}

function formatResetTime(iso: string): string {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function shortDate(isoDay: string): string {
  const parts = isoDay.split('-')
  if (parts.length !== 3) return isoDay
  return `${Number(parts[1])}/${Number(parts[2])}`
}

function StackedBar({
  segments,
  ariaLabel,
}: {
  segments: { key: string; label: string; percent: number; color: string }[]
  ariaLabel: string
}) {
  if (segments.length === 0) return null
  return (
    <div
      role="img"
      aria-label={ariaLabel}
      className="flex h-2.5 w-full overflow-hidden rounded-full bg-shade-22"
    >
      {segments.map((seg) => (
        <div
          key={seg.key}
          title={`${seg.label}: ${seg.percent}%`}
          style={{ width: `${Math.max(seg.percent, 0.5)}%`, backgroundColor: seg.color }}
          className="h-full transition-all first:rounded-l-full last:rounded-r-full"
        />
      ))}
    </div>
  )
}

function DailyMiniChart({
  days,
  formatVal,
  barColor,
}: {
  days: { day: string; value: number }[]
  formatVal: (v: number) => string
  barColor: string
}) {
  const max = Math.max(...days.map((d) => d.value), 1)
  return (
    <div className="mt-4 pt-3 border-t border-shade-22">
      <div className="mb-2 flex items-center justify-between text-[11px] text-shade-99">
        <span>{t('Last 7 days')}</span>
      </div>
      <div className="grid grid-cols-7 gap-1.5 items-end h-14">
        {days.map((d) => {
          const pct = d.value > 0 ? Math.max(10, Math.round((d.value / max) * 100)) : 4
          return (
            <div
              key={d.day}
              title={`${d.day}: ${formatVal(d.value)}`}
              className="flex flex-col items-center gap-1 h-full justify-end"
            >
              <div className="w-full flex-1 flex items-end">
                <div
                  style={{
                    height: `${pct}%`,
                    backgroundColor: d.value > 0 ? barColor : undefined,
                  }}
                  className={`w-full rounded-t ${d.value > 0 ? 'opacity-85' : 'bg-shade-22'}`}
                />
              </div>
              <span className="text-[10px] text-shade-88 tabular-nums">{shortDate(d.day)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export default function ApiUsage() {
  const [data, setData] = useState<UsageResponse | null>(null)
  const [range, setRange] = useState<'today' | '7d'>('today')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (forceCredit = false) => {
    if (forceCredit) setRefreshing(true)
    else setLoading(true)
    setError(null)
    try {
      const url = forceCredit ? '/api/settings/usage?refresh_credit=1' : '/api/settings/usage'
      const res = await apiFetch(url, { quiet: true })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setData(await res.json())
    } catch {
      setError(t('Could not load API usage.'))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load(false)
  }, [load])

  if (loading && !data) {
    return <div className="text-sm text-shade-99">{t('Loading…')}</div>
  }
  if (error && !data) {
    return <div className="text-sm text-tint-e0a0a0">{error}</div>
  }
  if (!data) return null

  const { youtube: yt, ai } = data
  const ytWindow = range === 'today' ? yt.today : yt.last_7_days
  const aiWindow = range === 'today' ? ai.today : ai.last_7_days

  const ytSourceLabel =
    yt.source === 'own'
      ? t('Your YouTube account')
      : yt.source === 'shared'
        ? t('Shared via sync server')
        : t('Not connected')

  const aiSourceLabel =
    ai.source === 'own'
      ? t('Your OpenRouter key')
      : ai.source === 'shared'
        ? t('Shared via sync server')
        : t('Not configured')

  const resetTime = formatResetTime(yt.resets_at)
  const ytLimitPct = Math.min(100, yt.today.percent_of_limit)
  const ytLimitBarColor =
    ytLimitPct >= 90 ? '#ef4444' : ytLimitPct >= 70 ? '#f59e0b' : '#10b981'

  const ytSegments = ytWindow.breakdown.map((b) => {
    const meta = YT_META[b.category] ?? YT_META.other
    return { key: b.category, label: t(meta.label), percent: b.percent, color: meta.color }
  })

  const aiSegments = aiWindow.breakdown.map((b) => {
    const meta = AI_META[b.feature] ?? AI_META.other
    return { key: b.feature, label: t(meta.label), percent: b.percent, color: meta.color }
  })

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={t('Time range')}
          className="inline-flex rounded-full border border-shade-2a bg-shade-16 p-0.5 text-xs"
        >
          <button
            type="button"
            aria-pressed={range === 'today'}
            onClick={() => setRange('today')}
            className={`cursor-pointer rounded-full px-3 py-1 font-medium transition-colors ${
              range === 'today' ? 'bg-white text-black' : 'text-shade-aa hover:text-white'
            }`}
          >
            {t('Today')}
          </button>
          <button
            type="button"
            aria-pressed={range === '7d'}
            onClick={() => setRange('7d')}
            className={`cursor-pointer rounded-full px-3 py-1 font-medium transition-colors ${
              range === '7d' ? 'bg-white text-black' : 'text-shade-aa hover:text-white'
            }`}
          >
            {t('Last 7 days')}
          </button>
        </div>

        <button
          type="button"
          disabled={refreshing}
          onClick={() => void load(true)}
          className="cursor-pointer rounded-full border border-shade-3f bg-shade-1c px-3 py-1 text-xs text-shade-dd hover:bg-shade-27 hover:text-white disabled:opacity-50"
        >
          {refreshing ? t('Refreshing…') : t('Refresh')}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-tint-5c2b2b bg-tint-2a1a1a px-3 py-2 text-xs text-tint-e0a0a0">
          {error}
        </div>
      )}

      {/* YouTube Data API card */}
      <section className="rounded-xl border border-shade-2a bg-shade-16 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-white">{t('YouTube Data API')}</h3>
            <span className="rounded-full border border-shade-3f px-2 py-0.5 text-[11px] text-shade-aa">
              {ytSourceLabel}
            </span>
          </div>
          {resetTime && (
            <span className="text-xs text-shade-99">
              {t('Resets daily at {time}', { time: resetTime })}
            </span>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2">
          {range === 'today' ? (
            <>
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-bold tabular-nums text-white">
                  {yt.today.units.toLocaleString()}
                </span>
                <span className="text-xs text-shade-99">
                  / {yt.daily_limit.toLocaleString()} {t('units')}
                </span>
              </div>
              <span className="text-xs font-medium tabular-nums text-shade-dd">
                {yt.today.percent_of_limit}% {t('of daily quota')}
              </span>
            </>
          ) : (
            <>
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-bold tabular-nums text-white">
                  {yt.last_7_days.units.toLocaleString()}
                </span>
                <span className="text-xs text-shade-99">{t('units')}</span>
              </div>
              <span className="text-xs text-shade-aa tabular-nums">
                {t('~{n} / day', { n: Math.round(yt.last_7_days.units / 7).toLocaleString() })}
              </span>
            </>
          )}
        </div>

        {range === 'today' && (
          <div
            role="progressbar"
            aria-label={t('Daily YouTube Data API quota used')}
            aria-valuenow={yt.today.units}
            aria-valuemin={0}
            aria-valuemax={yt.daily_limit}
            className="mt-2 h-2 w-full overflow-hidden rounded-full bg-shade-22"
          >
            <div
              style={{
                width: yt.today.units > 0 ? `${Math.max(ytLimitPct, 1)}%` : '0%',
                backgroundColor: ytLimitBarColor,
              }}
              className="h-full rounded-full transition-all"
            />
          </div>
        )}

        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between text-xs text-shade-aa">
            <span>{t('Usage breakdown')}</span>
            {ytWindow.breakdown.length > 0 && (
              <span className="text-[11px] text-shade-99">{t('Share of units spent')}</span>
            )}
          </div>
          {ytWindow.breakdown.length === 0 ? (
            <p className="text-xs text-shade-99">
              {t('No YouTube Data API calls recorded for this period yet.')}
            </p>
          ) : (
            <>
              <StackedBar segments={ytSegments} ariaLabel={t('YouTube API usage by task')} />
              <ul className="mt-3 flex flex-col gap-2">
                {ytWindow.breakdown.map((item) => {
                  const meta = YT_META[item.category] ?? YT_META.other
                  return (
                    <li key={item.category} className="flex items-center justify-between gap-3 text-xs">
                      <span className="flex min-w-0 items-center gap-2 text-shade-dd">
                        <span
                          aria-hidden="true"
                          style={{ backgroundColor: meta.color }}
                          className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                        />
                        <span className="truncate">{t(meta.label)}</span>
                      </span>
                      <span className="flex flex-shrink-0 items-baseline gap-2.5 tabular-nums">
                        <span className="text-shade-99">
                          {tn(item.units, '{n} unit', '{n} units')}
                        </span>
                        <span className="w-12 text-right font-medium text-white">
                          {item.percent.toFixed(1)}%
                        </span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </div>

        <DailyMiniChart
          days={yt.last_7_days.days.map((d) => ({ day: d.day, value: d.units }))}
          formatVal={(v) => tn(v, '{n} unit', '{n} units')}
          barColor="#10b981"
        />
      </section>

      {/* AI / OpenRouter card */}
      <section className="rounded-xl border border-shade-2a bg-shade-16 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-white">{t('AI (OpenRouter)')}</h3>
            <span className="rounded-full border border-shade-3f px-2 py-0.5 text-[11px] text-shade-aa">
              {aiSourceLabel}
            </span>
          </div>
          {ai.openrouter && ai.openrouter.usage_usd !== null && (
            <span className="text-xs text-shade-aa tabular-nums">
              {ai.openrouter.limit_usd !== null
                ? t('{used} of {limit} used', {
                    used: formatUsd(ai.openrouter.usage_usd),
                    limit: formatUsd(ai.openrouter.limit_usd),
                  })
                : t('{used} total used', { used: formatUsd(ai.openrouter.usage_usd) })}
            </span>
          )}
          {!ai.openrouter && ai.shared && (
            <span className="text-xs text-shade-aa tabular-nums">
              {t('{used} of {limit} this month', {
                used: formatUsd(ai.shared.spent_usd),
                limit: formatUsd(ai.shared.cap_usd),
              })}
            </span>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold tabular-nums text-white">
              {formatCompact(aiWindow.total_tokens)}
            </span>
            <span className="text-xs text-shade-99">{t('tokens')}</span>
          </div>
          <div className="flex items-baseline gap-3 text-xs text-shade-aa tabular-nums">
            <span>{tn(aiWindow.calls, '{n} call', '{n} calls')}</span>
            {aiWindow.cost_usd > 0 && (
              <span className="font-medium text-white">{formatUsd(aiWindow.cost_usd)}</span>
            )}
          </div>
        </div>

        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between text-xs text-shade-aa">
            <span>{t('Usage breakdown')}</span>
            {aiWindow.breakdown.length > 0 && (
              <span className="text-[11px] text-shade-99">{t('Share of tokens')}</span>
            )}
          </div>
          {aiWindow.breakdown.length === 0 ? (
            <p className="text-xs text-shade-99">
              {t('No AI calls recorded for this period yet.')}
            </p>
          ) : (
            <>
              <StackedBar segments={aiSegments} ariaLabel={t('AI usage by feature')} />
              <ul className="mt-3 flex flex-col gap-2">
                {aiWindow.breakdown.map((item) => {
                  const meta = AI_META[item.feature] ?? AI_META.other
                  return (
                    <li key={item.feature} className="flex items-center justify-between gap-3 text-xs">
                      <span className="flex min-w-0 items-center gap-2 text-shade-dd">
                        <span
                          aria-hidden="true"
                          style={{ backgroundColor: meta.color }}
                          className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                        />
                        <span className="truncate">{t(meta.label)}</span>
                      </span>
                      <span className="flex flex-shrink-0 items-baseline gap-2.5 tabular-nums">
                        <span className="text-shade-99">
                          {formatCompact(item.total_tokens)} · {tn(item.calls, '{n} call', '{n} calls')}
                        </span>
                        <span className="w-12 text-right font-medium text-white">
                          {item.percent.toFixed(1)}%
                        </span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </div>

        <DailyMiniChart
          days={ai.last_7_days.days.map((d) => ({ day: d.day, value: d.total_tokens }))}
          formatVal={(v) => `${formatCompact(v)} ${t('tokens')}`}
          barColor="#8b5cf6"
        />
      </section>
    </div>
  )
}
