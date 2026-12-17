import { useEffect, useReducer } from 'react'
import { t } from '../lib/i18n'
import { badgeShown, onSpeedKeys, setBadgeShown, setSkip, skipSeconds, speedKeys } from '../lib/speedKeys'

/** Redraw when a key (E, V) or the menu changes the skip length or badge. */
function useSpeedKeys() {
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  useEffect(() => onSpeedKeys(() => redraw()), [])
}

/** The skip length, as the control bar's button shows it: `10s`. */
export function SkipLabel() {
  useSpeedKeys()
  return <>{skipSeconds()}s</>
}

const ROW = 'flex w-full items-center gap-2 px-3 py-1.5 text-left tabular-nums hover:bg-white/10'
const HEAD = 'px-3 pb-1 pt-0.5 text-[11px] font-semibold uppercase tracking-wide text-white/60'

/** One column of the speed panel: a heading, then a ticked list. */
export function MenuColumn<T extends number>({ heading, items, current, label, onPick }: {
  heading: string
  items: readonly T[]
  current: T
  label: (v: T) => string
  onPick: (v: T) => void
}) {
  return (
    <div role="group" aria-label={heading} className="min-w-[5.5rem]">
      <div className={HEAD}>{heading}</div>
      {items.map((v) => (
        <button key={v} role="menuitemradio" aria-checked={v === current} onClick={() => onPick(v)} className={ROW}>
          <span className="w-4 shrink-0">{v === current && '✓'}</span>
          {label(v)}
        </button>
      ))}
    </div>
  )
}

/** The speed panel's second column: how far Z and X skip (what E steps
 *  through). Longest at the top, as the speeds are fastest at the top. */
export function SkipColumn() {
  useSpeedKeys()
  return (
    <MenuColumn
      heading={t('Skip')}
      items={[...speedKeys().skips].reverse()}
      current={skipSeconds()}
      label={(s) => `${s}s`}
      onPick={setSkip}
    />
  )
}

/** Under both columns: when the speed badge shows on the video. */
export function BadgeWhen() {
  useSpeedKeys()
  const always = badgeShown()
  const option = (on: boolean, text: string) => (
    <button
      role="menuitemradio"
      aria-checked={always === on}
      onClick={() => setBadgeShown(on)}
      className={`whitespace-nowrap rounded-full px-2.5 py-1 text-xs transition-colors ${always === on ? 'bg-white text-black' : 'text-white/80 hover:bg-white/10'}`}
    >
      {text}
    </button>
  )
  return (
    <div role="group" aria-label={t('Speed badge')} className="mt-1 border-t border-white/10 px-3 pb-1 pt-2">
      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-white/60">{t('Speed badge')}</div>
      <div className="flex gap-1">
        {option(true, t('Always'))}
        {option(false, t('Briefly'))}
      </div>
    </div>
  )
}
