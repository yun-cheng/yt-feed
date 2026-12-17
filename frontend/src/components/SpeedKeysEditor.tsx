import { useEffect, useState } from 'react'
import { DEFAULT_SPEED_KEYS, LIMITS, MAX_SKIPS, cleanSpeedKeys, type SpeedKeys } from '../lib/speedKeys'
import { t } from '../lib/i18n'

type Field = 'prefer' | 'step' | 'fast' | 'slow' | 'skips'

const FIELDS: { key: Field; label: string; unit: string }[] = [
  { key: 'prefer', label: 'Your speed (A)', unit: '×' },
  { key: 'step', label: 'Step (S / D)', unit: '×' },
  { key: 'fast', label: 'Holding X', unit: '×' },
  { key: 'slow', label: 'Holding Z', unit: '×' },
  { key: 'skips', label: 'Skip lengths (E)', unit: 's' },
]

const show = (v: SpeedKeys, k: Field) => (k === 'skips' ? v.skips.join(', ') : String(v[k]))

/** What was typed into one field, or null if it isn't usable. */
function parse(k: Field, text: string): number | number[] | null {
  if (k === 'skips') {
    const parts = text.split(/[,\s]+/).map((s) => s.trim().replace(/s$/i, '')).filter(Boolean)
    const nums = parts.map(Number)
    const [lo, hi] = LIMITS.skip
    if (!nums.length || nums.length > MAX_SKIPS || nums.some((n) => !Number.isFinite(n) || n < lo || n > hi)) return null
    return nums
  }
  const n = Number(text.trim().replace(/[x×]$/i, ''))
  const [lo, hi] = LIMITS[k]
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null
}

/**
 * The numbers the speed keys use, a field each. Saved when you leave a field
 * or press Enter; one that doesn't make sense is marked, not saved.
 */
export default function SpeedKeysEditor({ value, onChange }: {
  value: unknown
  onChange: (next: SpeedKeys) => void
}) {
  const saved = cleanSpeedKeys(value)
  const savedKey = JSON.stringify(saved)
  const [text, setText] = useState(() => Object.fromEntries(FIELDS.map((f) => [f.key, show(saved, f.key)])))
  const [bad, setBad] = useState<Field | null>(null)

  useEffect(() => {
    const s = JSON.parse(savedKey) as SpeedKeys
    setText(Object.fromEntries(FIELDS.map((f) => [f.key, show(s, f.key)])))
    setBad(null)
  }, [savedKey])

  const commit = (k: Field) => {
    if (text[k].trim() === show(saved, k)) { setBad(null); return }
    const got = parse(k, text[k])
    if (got === null) { setBad(k); return }
    setBad(null)
    onChange(cleanSpeedKeys({ ...saved, [k]: got }))
  }

  return (
    <div className="mt-2">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {FIELDS.map((f) => (
          <label key={f.key} className="flex flex-col gap-1 text-[11px] text-shade-99">
            {t(f.label)}
            <input
              value={text[f.key]}
              onChange={(e) => setText((cur) => ({ ...cur, [f.key]: e.target.value }))}
              onBlur={() => commit(f.key)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); commit(f.key) }
                if (e.key === 'Escape') { setText((cur) => ({ ...cur, [f.key]: show(saved, f.key) })); setBad(null) }
              }}
              spellCheck={false}
              className={`min-w-0 rounded-lg border bg-shade-1c px-2 py-1.5 font-mono text-xs text-shade-dd ${
                bad === f.key ? 'border-tint-5c2b2b' : 'border-shade-3f'
              }`}
            />
          </label>
        ))}
      </div>
      <div className="mt-1 flex items-center gap-2">
        <p className={`flex-1 text-xs ${bad ? 'text-tint-e0a0a0' : 'text-shade-99'}`}>
          {bad === 'skips'
            ? t('Up to {max} lengths in seconds, like 2, 5, 10.', { max: MAX_SKIPS })
            : bad
              ? t('Between {lo} and {hi}.', { lo: LIMITS[bad][0], hi: LIMITS[bad][1] })
              : t('Speeds as numbers, like 1.3; skip lengths in seconds.')}
        </p>
        <button
          onClick={() => onChange(DEFAULT_SPEED_KEYS)}
          disabled={savedKey === JSON.stringify(DEFAULT_SPEED_KEYS)}
          className="flex-shrink-0 cursor-pointer rounded-full border border-shade-3f px-3 py-1.5 text-xs text-shade-cc hover:bg-white/5 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
        >
          {t('Reset')}
        </button>
      </div>
    </div>
  )
}
