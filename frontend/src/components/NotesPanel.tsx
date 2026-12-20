/**
 * The panel's Notes tab: what you write about a video — a freeform note (with
 * one-click timestamp insertion and jump chips), labels, and structured fields
 * that each hold several values (Actors: Ann, Bo).
 *
 * Saved as you go, whole (routers/notes.py): every change schedules one PUT of
 * everything the tab holds, a moment after the last keystroke, and leaving the
 * video or the page sends whatever is still waiting. Nothing is saved before
 * the video's notes have arrived, so an empty tab can't overwrite them.
 *
 * Typing here never reaches the player: its shortcuts ignore keys from inputs
 * and textareas. Escape hands the keyboard back, as it does in Ask.
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { apiFetch } from '../lib/api'
import { t } from '../lib/i18n'
import { TIMESTAMP_RE } from '../lib/richText'
import { formatTime } from '../lib/time'
import { PanelScroll } from './VideoPanel'
import { rememberNotes } from '../hooks/notesStore'

export type NoteField = { name: string; values: string[] }
export type VideoNotes = { labels: string[]; fields: NoteField[]; note: string }
type Suggestions = { labels: string[]; fields: Record<string, string[]> }

const EMPTY: VideoNotes = { labels: [], fields: [], note: '' }
// Long enough that a word typed is one save, short enough that closing the tab
// straight after rarely has anything left to send.
const SAVE_DELAY_MS = 700
const MAX_QUICK_PICKS = 6

const same = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()
const has = (list: string[], item: string) => list.some((x) => same(x, item))

/** The suggestions for one field, found by its name in any case. */
function valuesFor(s: Suggestions, name: string): string[] {
  const key = Object.keys(s.fields).find((k) => same(k, name))
  return key ? s.fields[key] : []
}

/** Unique timestamps mentioned in the note, in order of appearance. */
function noteTimestamps(text: string): { label: string; seconds: number }[] {
  const found: { label: string; seconds: number }[] = []
  const seen = new Set<number>()
  TIMESTAMP_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TIMESTAMP_RE.exec(text)) !== null) {
    const [full, hh, mm, ss] = m
    const seconds = (hh ? Number(hh) * 3600 : 0) + Number(mm) * 60 + Number(ss)
    if (!seen.has(seconds)) {
      seen.add(seconds)
      found.push({ label: full, seconds })
    }
  }
  return found
}

const X_ICON = (
  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
    <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
  </svg>
)

const PLUS_ICON = (
  <svg className="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
    <path strokeLinecap="round" d="M12 5v14M5 12h14" />
  </svg>
)

function Chip({ children, onRemove }: { children: string; onRemove: () => void }) {
  return (
    <span className="flex max-w-full items-center gap-1 rounded-full bg-white/15 py-0.5 pl-2.5 pr-1 text-xs font-medium text-white ring-1 ring-white/10">
      <span className="truncate">{children}</span>
      <button
        type="button"
        onClick={onRemove}
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-shade-cc transition-colors hover:bg-white/20 hover:text-white"
        title={t('Remove {name}', { name: children })}
        aria-label={t('Remove {name}', { name: children })}
      >
        {X_ICON}
      </button>
    </span>
  )
}

/** One-click pills for previously used labels, fields, or values. */
function QuickPicks({ items, onPick, className = 'mt-1.5' }: {
  items: string[]
  onPick: (value: string) => void
  className?: string
}) {
  if (!items.length) return null
  return (
    <div className={`flex flex-wrap gap-1 ${className}`}>
      {items.slice(0, MAX_QUICK_PICKS).map((item) => (
        <button
          key={item}
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onPick(item)}
          className="inline-flex max-w-full items-center gap-1 rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] text-shade-aa ring-1 ring-white/10 transition-colors hover:bg-white/15 hover:text-white"
        >
          {PLUS_ICON}
          <span className="truncate">{item}</span>
        </button>
      ))}
    </div>
  )
}

/**
 * A line of an entry box: Enter (or a comma) adds what's typed, Backspace on
 * an empty box takes back the last one. Offers `suggestions` through the
 * browser's own list, minus what's already there.
 */
function AddBox({ placeholder, suggestions, onAdd, onBackspace, onFocus, onBlur, label, inputRef }: {
  placeholder: string
  suggestions: string[]
  onAdd: (value: string) => void
  onBackspace?: () => void
  onFocus?: () => void
  onBlur?: () => void
  label: string
  inputRef?: (el: HTMLInputElement | null) => void
}) {
  const [draft, setDraft] = useState('')
  const listId = useId()
  const add = () => {
    if (draft.trim()) onAdd(draft.trim())
    setDraft('')
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      // Not while an IME is composing: Enter there picks the characters
      // (keyCode 229 covers Safari's inverted compositionend/keydown order).
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
      e.preventDefault()
      add()
    } else if (e.key === 'Backspace' && !draft && onBackspace) {
      onBackspace()
    } else if (e.key === 'Escape') {
      e.stopPropagation()
      e.currentTarget.blur()
    }
  }
  return (
    <>
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => {
          // A pick from the list arrives as a change, not a key: add it whole.
          const v = e.target.value
          if ((e.nativeEvent as InputEvent).inputType === 'insertReplacementText' && suggestions.includes(v)) {
            onAdd(v); setDraft(''); return
          }
          setDraft(v)
        }}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={() => { add(); onBlur?.() }}
        list={suggestions.length ? listId : undefined}
        placeholder={placeholder}
        aria-label={label}
        className="min-w-[6rem] flex-1 bg-transparent py-0.5 text-xs text-white placeholder:text-shade-88 focus:outline-none"
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.map((s) => <option key={s} value={s} />)}
        </datalist>
      )}
    </>
  )
}

function SectionHeader({ icon, title, count, trailing }: {
  icon: ReactNode
  title: string
  count?: number
  trailing?: ReactNode
}) {
  return (
    <div className="mb-1.5 flex items-center gap-1.5">
      <span className="text-shade-99" aria-hidden>{icon}</span>
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-shade-aa">{title}</h3>
      {count !== undefined && count > 0 && (
        <span className="rounded-full bg-white/10 px-1.5 py-px text-[10px] font-medium tabular-nums text-shade-cc">
          {count}
        </span>
      )}
      {trailing && <div className="ml-auto flex items-center gap-1.5">{trailing}</div>}
    </div>
  )
}

const SURFACE = 'rounded-xl bg-white/[0.06] ring-1 ring-white/10 transition-colors focus-within:bg-white/[0.09] focus-within:ring-white/25'

type Props = {
  videoId: string
  /** Current player time in seconds, for one-click timestamp insertion. */
  currentTime?: number
  /** On-demand getter for player time so playback polling doesn't re-render NotesPanel. */
  getCurrentTime?: () => number
  /** Whether the Notes tab is currently visible (drives 1 Hz display refresh when using getCurrentTime). */
  active?: boolean
  /** Seek callback so timestamps written in the note become jump chips. */
  onSeek?: (seconds: number) => void
}

function TimestampInsertButton({
  currentTime,
  getCurrentTime,
  active = true,
  onInsert,
}: {
  currentTime?: number
  getCurrentTime?: () => number
  active?: boolean
  onInsert: (seconds: number) => void
}) {
  const [polledSec, setPolledSec] = useState(() => (getCurrentTime ? Math.floor(getCurrentTime()) : 0))

  useEffect(() => {
    if (!getCurrentTime || !active) return
    const sync = () => {
      const next = Math.floor(getCurrentTime())
      setPolledSec((prev) => (prev === next ? prev : next))
    }
    sync()
    const id = window.setInterval(sync, 500)
    return () => window.clearInterval(id)
  }, [getCurrentTime, active])

  if (currentTime === undefined && !getCurrentTime) return null
  const shownTime = currentTime !== undefined ? currentTime : polledSec

  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onInsert(getCurrentTime ? getCurrentTime() : (currentTime ?? 0))}
      title={t('Insert timestamp')}
      aria-label={t('Insert timestamp')}
      className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 font-mono text-[11px] text-shade-dd transition-colors hover:bg-white/20 hover:text-white"
    >
      <svg className="h-3 w-3 text-tint-3ea6ff" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
        <circle cx="12" cy="12" r="9" />
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 7v5l3 2" />
      </svg>
      {formatTime(shownTime)}
    </button>
  )
}

function NotesPanel({ videoId, currentTime, getCurrentTime, active = true, onSeek }: Props) {
  const [notes, setNotes] = useState<VideoNotes | null>(null)
  const [suggestions, setSuggestions] = useState<Suggestions>({ labels: [], fields: {} })
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  // What's waiting to be sent, and its timer — refs so leaving can send it.
  const pending = useRef<VideoNotes | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const noteRef = useRef<HTMLTextAreaElement | null>(null)
  const labelBoxRef = useRef<HTMLInputElement | null>(null)
  const valueBoxes = useRef(new Map<string, HTMLInputElement>())
  const [focusField, setFocusField] = useState<string | null>(null)
  const [activeField, setActiveField] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    apiFetch(`/api/notes/video/${encodeURIComponent(videoId)}`)
      .then((r) => (r.ok ? r.json() : EMPTY))
      .then((n: VideoNotes) => { if (alive) setNotes({ labels: n.labels, fields: n.fields, note: n.note }) })
      .catch(() => { if (alive) setNotes(EMPTY) })
    apiFetch('/api/notes/suggestions', { quiet: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((s: Suggestions | null) => { if (alive && s) setSuggestions(s) })
      .catch(() => {})
    return () => { alive = false }
  }, [videoId])

  const send = useCallback((body: VideoNotes, keepalive = false) => {
    pending.current = null
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
    setStatus('saving')
    return apiFetch(`/api/notes/video/${encodeURIComponent(videoId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive,
    })
      .then(async (r) => {
        if (!r.ok) return
        // The cards' copy, as the server kept it — sent on leaving too, so
        // the card you go back to already shows it.
        rememberNotes(videoId, await r.json())
        if (!pending.current) setStatus('saved')
      })
      .catch(() => {})
  }, [videoId])

  // Leaving — another video, or the page — sends what hasn't gone yet.
  useEffect(() => {
    const flush = () => { if (pending.current) void send(pending.current, true) }
    window.addEventListener('pagehide', flush)
    return () => { window.removeEventListener('pagehide', flush); flush() }
  }, [send])

  const change = (next: VideoNotes) => {
    setNotes(next)
    pending.current = next
    setStatus('idle')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => { if (pending.current) void send(pending.current) }, SAVE_DELAY_MS)
  }

  // A field just made gets the cursor in its value box.
  useEffect(() => {
    if (focusField === null) return
    valueBoxes.current.get(focusField.toLocaleLowerCase())?.focus()
    setFocusField(null)
  }, [focusField, notes])

  const jumps = useMemo(
    () => (onSeek && notes?.note ? noteTimestamps(notes.note) : []),
    [onSeek, notes?.note],
  )

  if (!notes) {
    return (
      <PanelScroll>
        <div role="status" aria-label={t('Loading…')} className="space-y-4 py-1">
          <div className="h-28 animate-pulse rounded-xl bg-white/[0.06]" />
          <div className="h-11 animate-pulse rounded-xl bg-white/[0.06]" />
          <div className="h-16 animate-pulse rounded-xl bg-white/[0.06]" />
        </div>
      </PanelScroll>
    )
  }

  const addLabel = (label: string) => {
    if (!has(notes.labels, label)) change({ ...notes, labels: [...notes.labels, label] })
  }
  const setField = (i: number, values: string[]) => change({
    ...notes, fields: notes.fields.map((f, j) => (j === i ? { ...f, values } : f)),
  })
  const addField = (name: string) => {
    if (!has(notes.fields.map((f) => f.name), name)) {
      change({ ...notes, fields: [...notes.fields, { name, values: [] }] })
    }
    setFocusField(name)
  }

  const insertTimestamp = (seconds: number) => {
    const stamp = formatTime(seconds)
    const el = noteRef.current
    const text = notes.note
    const focused = Boolean(el && document.activeElement === el)
    const start = focused && el ? el.selectionStart : text.length
    const end = focused && el ? el.selectionEnd : text.length
    const before = text.slice(0, start)
    const after = text.slice(end)
    const lead = !before.length
      ? ''
      : !focused
        ? (before.endsWith('\n') ? '' : '\n')
        : (/[\s([{-]$/.test(before) ? '' : ' ')
    const trail = after.length === 0 || !/^\s/.test(after) ? ' ' : ''
    const inserted = `${lead}${stamp}${trail}`
    const nextNote = `${before}${inserted}${after}`
    const caret = before.length + inserted.length
    change({ ...notes, note: nextNote })
    requestAnimationFrame(() => {
      if (!noteRef.current) return
      noteRef.current.focus()
      noteRef.current.setSelectionRange(caret, caret)
    })
  }

  const unusedLabels = suggestions.labels.filter((s) => !has(notes.labels, s))
  const unusedFields = Object.keys(suggestions.fields).filter((s) => !has(notes.fields.map((f) => f.name), s))

  return (
    <PanelScroll>
      <div className="space-y-4">
        <section>
          <SectionHeader
            icon={(
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h10" />
              </svg>
            )}
            title={t('Note')}
            trailing={(
              <>
                <span className="inline-flex items-center gap-1 text-[11px] text-shade-99" aria-live="polite">
                  {status === 'saving' && (
                    <>
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-tint-3ea6ff" aria-hidden />
                      {t('Saving…')}
                    </>
                  )}
                  {status === 'saved' && (
                    <>
                      <svg className="h-3 w-3 text-tint-7ac77a" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                      {t('Saved')}
                    </>
                  )}
                </span>
                <TimestampInsertButton
                  currentTime={currentTime}
                  getCurrentTime={getCurrentTime}
                  active={active}
                  onInsert={insertTimestamp}
                />
              </>
            )}
          />
          <div className={SURFACE}>
            <textarea
              ref={noteRef}
              value={notes.note}
              onChange={(e) => change({ ...notes, note: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); e.currentTarget.blur() } }}
              rows={4}
              placeholder={t('Write anything about this video…')}
              aria-label={t('Note')}
              className="block max-h-[45vh] min-h-[6.5rem] w-full resize-y bg-transparent px-3 py-2.5 text-(length:--panel-body) leading-relaxed text-white placeholder:text-shade-88 focus:outline-none [field-sizing:content]"
            />
            {jumps.length > 0 && onSeek && (
              <div className="flex flex-wrap items-center gap-1.5 border-t border-white/[0.08] px-2.5 py-1.5">
                {jumps.map((j) => (
                  <button
                    key={j.seconds}
                    type="button"
                    onClick={() => onSeek(j.seconds)}
                    title={t('Jump to {time}', { time: j.label })}
                    aria-label={t('Jump to {time}', { time: j.label })}
                    className="rounded-md bg-tint-3ea6ff/15 px-1.5 py-0.5 font-mono text-[11px] text-tint-3ea6ff transition-colors hover:bg-tint-3ea6ff/25"
                  >
                    {j.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>

        <section>
          <SectionHeader
            icon={(
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
                <circle cx="7" cy="7" r="1.2" fill="currentColor" stroke="none" />
              </svg>
            )}
            title={t('Labels')}
            count={notes.labels.length}
          />
          <div
            onClick={(e) => { if (e.target === e.currentTarget) labelBoxRef.current?.focus() }}
            className={`flex flex-wrap items-center gap-1.5 px-2.5 py-2 ${SURFACE}`}
          >
            {notes.labels.map((l) => (
              <Chip key={l} onRemove={() => change({ ...notes, labels: notes.labels.filter((x) => x !== l) })}>{l}</Chip>
            ))}
            <AddBox
              inputRef={(el) => { labelBoxRef.current = el }}
              label={t('Add a label')}
              placeholder={t('Add a label')}
              suggestions={unusedLabels}
              onAdd={addLabel}
              onBackspace={() => notes.labels.length && change({ ...notes, labels: notes.labels.slice(0, -1) })}
            />
          </div>
          <QuickPicks items={unusedLabels} onPick={addLabel} />
        </section>

        <section>
          <SectionHeader
            icon={(
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path strokeLinecap="round" d="M9 4v16M3 10h18" />
              </svg>
            )}
            title={t('Fields')}
            count={notes.fields.length}
          />
          <div className="divide-y divide-white/[0.08] overflow-hidden rounded-xl bg-white/[0.06] ring-1 ring-white/10">
            {notes.fields.map((f, i) => {
              const unusedValues = valuesFor(suggestions, f.name).filter((s) => !has(f.values, s))
              const showValuePicks = activeField === f.name || f.values.length === 0
              return (
                <div
                  key={f.name}
                  data-testid="note-field"
                  className="group px-2.5 py-2 transition-colors focus-within:bg-white/[0.04]"
                >
                  <div className="mb-1 flex items-center gap-1">
                    <span className="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-wide text-shade-cc">{f.name}</span>
                    <button
                      type="button"
                      onClick={() => change({ ...notes, fields: notes.fields.filter((_, j) => j !== i) })}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-shade-aa transition-opacity hover:bg-white/15 hover:text-white hoverable:opacity-0 hoverable:group-hover:opacity-100 hoverable:focus-visible:opacity-100"
                      title={t('Remove the field {name}', { name: f.name })}
                      aria-label={t('Remove the field {name}', { name: f.name })}
                    >
                      {X_ICON}
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {f.values.map((v) => (
                      <Chip key={v} onRemove={() => setField(i, f.values.filter((x) => x !== v))}>{v}</Chip>
                    ))}
                    <AddBox
                      inputRef={(el) => {
                        const key = f.name.toLocaleLowerCase()
                        if (el) valueBoxes.current.set(key, el); else valueBoxes.current.delete(key)
                      }}
                      label={t('Add to {name}', { name: f.name })}
                      placeholder={t('Add to {name}', { name: f.name })}
                      suggestions={unusedValues}
                      onFocus={() => setActiveField(f.name)}
                      onBlur={() => setActiveField((cur) => (cur === f.name ? null : cur))}
                      onAdd={(v) => { if (!has(f.values, v)) setField(i, [...f.values, v]) }}
                      onBackspace={() => f.values.length && setField(i, f.values.slice(0, -1))}
                    />
                  </div>
                  {showValuePicks && (
                    <QuickPicks
                      items={unusedValues}
                      onPick={(v) => { if (!has(f.values, v)) setField(i, [...f.values, v]) }}
                    />
                  )}
                </div>
              )
            })}
            <div className="flex items-center gap-1.5 px-2.5 py-2 text-shade-99 transition-colors focus-within:bg-white/[0.04] focus-within:text-white">
              <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                <path strokeLinecap="round" d="M12 5v14M5 12h14" />
              </svg>
              <AddBox
                label={t('Add a field')}
                placeholder={t('Add a field, like Actors')}
                suggestions={unusedFields}
                onAdd={addField}
              />
            </div>
          </div>
          <QuickPicks items={unusedFields} onPick={addField} />
        </section>
      </div>
    </PanelScroll>
  )
}

export default memo(NotesPanel)
