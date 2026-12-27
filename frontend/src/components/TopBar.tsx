import { useEffect, useId, useRef, useState } from 'react'
import TimeSortControls, { sortOptionsFor } from './TimeSortControls'
import NotificationBell from './NotificationBell'
import type { TimeRange } from '../lib/timeWindow'
import { apiFetch } from '../lib/api'
import { getLang, t } from '../lib/i18n'

export type TopBarVariant =
  | 'feed' | 'youtubehome' | 'channels' | 'channel' | 'watchlater' | 'liked' | 'summaries' | 'downloads' | 'search'
  | 'playlists' | 'playlist' | 'imported' | 'history' | 'local' | 'settings' | 'admin'

export type ContentMode = 'videos' | 'shorts'
export type SearchMode = 'feed' | 'youtube'

const ShortsIcon = () => (
  <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M10 8.64v6.72L15.27 12 10 8.64zM17.77 10.32c1.71.94 2.38 3.09 1.5 4.82-.34.67-.87 1.2-1.5 1.55l-6.9 3.8c-1.71.94-3.86.31-4.8-1.4-.94-1.71-.31-3.86 1.4-4.8l.4-.22-.4-.22c-1.71-.94-2.34-3.09-1.4-4.8.94-1.71 3.09-2.34 4.8-1.4l6.9 3.8z"/>
  </svg>
)

const VideosIcon = () => (
  <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M4 5a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2v-3l4 3V7l-4 3V7a2 2 0 00-2-2H4z"/>
  </svg>
)

// Videos ↔ Shorts: what the feed / channel / history pages show. One track, the
// choice lit inside it, two equal columns so lighting the other half never
// shifts anything. Its words go where the header is narrow (the header is the
// container), leaving the icons, which is why each half carries its name as a
// label and tooltip too.
const ContentModeSwitch = ({ mode, onChange }: { mode: ContentMode; onChange: (m: ContentMode) => void }) => (
  <div className="grid flex-shrink-0 grid-cols-2 rounded-full bg-shade-27 p-0.5 text-sm">
    {(['videos', 'shorts'] as const).map((m) => {
      const label = m === 'videos' ? t('Videos') : t('Shorts')
      return (
        <button
          key={m}
          onClick={() => onChange(m)}
          aria-pressed={mode === m}
          aria-label={label}
          title={label}
          className={`flex items-center justify-center gap-1.5 rounded-full px-3 py-[5px] font-medium transition-colors ${
            mode === m ? 'bg-white text-black' : 'text-shade-aa hover:text-white'
          }`}
        >
          {m === 'videos' ? <VideosIcon /> : <ShortsIcon />}
          <span className="hidden @min-[48rem]:inline">{label}</span>
        </button>
      )
    })}
  </div>
)

type Props = {
  variant?: TopBarVariant
  // Absent on a page with no time window — that's what hides the slider.
  age?: TimeRange
  onAgeChange: (r: TimeRange) => void
  count?: number
  sort: string
  onSortChange: (s: string) => void
  onToggleCollapse: () => void
  searchQuery?: string
  onSearchChange?: (q: string) => void
  onSearchFocus?: () => void
  // Switch between searching channels you follow (My Feed) and global YouTube search.
  searchMode?: SearchMode
  onSearchModeChange?: (mode: SearchMode) => void
  onSearchSubmit?: (q: string) => void
  // Search scope. A search normally covers every channel you follow; this one
  // button narrows it to the channel on screen and widens it again. Present
  // only when there IS such a channel; `scoped` is whether it's on.
  scoped?: boolean
  onScopeToggle?: () => void
  // What the scope is — "In this channel", "In history".
  scopeLabel?: string
  // Passed through to the sort row: a search is narrowing the page, so it can
  // offer to order by relevance.
  searching?: boolean
  // Set on the Imported page: renders the "Import" button at the top right.
  onImport?: () => void
  // Present only on the pages that split into Videos and Shorts.
  contentMode?: ContentMode
  onContentModeChange?: (m: ContentMode) => void
}

const YouTubeMiniIcon = () => (
  <svg className="w-3.5 h-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M21.58 7.19a2.75 2.75 0 0 0-1.94-1.95C17.93 4.78 12 4.78 12 4.78s-5.93 0-7.64.46a2.75 2.75 0 0 0-1.94 1.95A28.7 28.7 0 0 0 2 12a28.7 28.7 0 0 0 .42 4.81 2.75 2.75 0 0 0 1.94 1.95c1.71.46 7.64.46 7.64.46s5.93 0 7.64-.46a2.75 2.75 0 0 0 1.94-1.95A28.7 28.7 0 0 0 22 12a28.7 28.7 0 0 0-.42-4.81zM10 15.1V8.9l5.2 3.1-5.2 3.1z"/>
  </svg>
)

export default function TopBar({ variant = 'feed', age, onAgeChange, count, sort, onSortChange, onToggleCollapse, searchQuery, onSearchChange, onSearchFocus, searchMode = 'feed', onSearchModeChange, onSearchSubmit, scoped = false, onScopeToggle, scopeLabel = t('In this channel'), searching, onImport, contentMode = 'videos', onContentModeChange }: Props) {
  const listboxId = useId()
  const searchBoxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const skipNextSuggestRef = useRef(false)
  const [focused, setFocused] = useState(false)
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)

  const trimmedQuery = (searchQuery ?? '').trim()

  // Live YouTube keyword suggestions whenever the user is typing in the box.
  useEffect(() => {
    if (!focused || !trimmedQuery) {
      setSuggestions([])
      setDropdownOpen(false)
      setActiveIndex(-1)
      return
    }
    if (skipNextSuggestRef.current) {
      skipNextSuggestRef.current = false
      return
    }
    const ctrl = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const res = await apiFetch(
          `/api/search/suggest?q=${encodeURIComponent(trimmedQuery)}&hl=${encodeURIComponent(getLang())}`,
          { quiet: true, signal: ctrl.signal },
        )
        if (!res.ok) return
        const data = await res.json()
        const list = Array.isArray(data?.suggestions)
          ? data.suggestions.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          : []
        setSuggestions(list)
        setDropdownOpen(list.length > 0)
        setActiveIndex(-1)
      } catch { /* aborted or offline */ }
    }, 120)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [focused, trimmedQuery])

  const pickSuggestion = (text: string) => {
    skipNextSuggestRef.current = true
    setDropdownOpen(false)
    setActiveIndex(-1)
    setSuggestions([])
    onSearchChange?.(text)
    onSearchSubmit?.(text)
  }

  const submitCurrent = () => {
    setDropdownOpen(false)
    setActiveIndex(-1)
    onSearchSubmit?.(searchQuery ?? '')
  }

  const showSuggestions = dropdownOpen && suggestions.length > 0

  // Search, playlists, local folders and settings show no bar at all: their
  // order is the library's own and there's nothing to window. Every other page
  // gets its own sort buttons, and the slider only if a window came with them.
  const controls = sortOptionsFor(variant) && (
    <TimeSortControls
      variant={variant}
      age={age}
      onAgeChange={onAgeChange}
      count={count}
      sort={sort}
      onSortChange={onSortChange}
      searching={searching}
    />
  )

  return (
    <header className="@container bg-shade-0f">
      {/* Row 1: (mobile menu button) + the Videos / Shorts switch at the left,
          the search centered in what's left */}
      <div className="flex items-center py-2">
        {/* Left: menu button — mobile only (desktop toggle + logo live in the
            sidebar) — then the switch, on the pages that have one, lined up
            with the page's content below. */}
        <div className={`flex items-center gap-3 pl-4 flex-shrink-0 ${onContentModeChange ? '' : 'md:hidden'}`}>
          <button
            onClick={onToggleCollapse}
            className="-m-2 p-2 text-shade-aa hover:text-white transition-colors flex-shrink-0 md:hidden"
            aria-label={t('Toggle sidebar')}
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          {onContentModeChange && <ContentModeSwitch mode={contentMode} onChange={onContentModeChange} />}
        </div>

        <div className="flex-1 flex justify-center min-w-0 pl-2 pr-1 sm:px-2 md:px-4">
          <div
            ref={searchBoxRef}
            onBlur={(e) => {
              if (!searchBoxRef.current?.contains(e.relatedTarget as Node | null)) {
                setFocused(false)
                setDropdownOpen(false)
                setActiveIndex(-1)
              }
            }}
            className="relative w-full min-w-0 max-w-2xl"
          >
            <div className="flex items-center w-full min-w-0 bg-shade-12 border border-shade-30 rounded-full focus-within:border-tint-3ea6ff transition-colors">
              {onSearchModeChange && (
                <div
                  role="group"
                  aria-label={t('Search source')}
                  className="flex items-center flex-shrink-0 ml-1 p-0.5 rounded-full bg-shade-27 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => {
                      onSearchModeChange('feed')
                      if (!trimmedQuery) inputRef.current?.focus()
                    }}
                    aria-pressed={searchMode === 'feed' && !scoped}
                    aria-label={t('My Feed')}
                    className={`px-2.5 py-1.5 sm:py-1 rounded-full transition-colors cursor-pointer ${
                      searchMode === 'feed' && !scoped
                        ? 'bg-white text-black font-medium'
                        : 'text-shade-aa hover:text-white'
                    }`}
                  >
                    {/* A phone has no room for the word beside the scope button. */}
                    <svg className="h-4 w-4 sm:hidden" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z" />
                    </svg>
                    <span className="hidden sm:inline">{t('My Feed')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onSearchModeChange('youtube')
                      if (!trimmedQuery) inputRef.current?.focus()
                    }}
                    aria-pressed={searchMode === 'youtube'}
                    aria-label={t('Search YouTube')}
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 sm:py-1 rounded-full transition-colors cursor-pointer ${
                      searchMode === 'youtube'
                        ? 'bg-white text-black font-medium'
                        : 'text-shade-aa hover:text-white'
                    }`}
                  >
                    <YouTubeMiniIcon />
                    <span className="hidden sm:inline">YouTube</span>
                  </button>
                </div>
              )}
              <input
                ref={inputRef}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={showSuggestions}
                aria-controls={listboxId}
                aria-activedescendant={showSuggestions && activeIndex >= 0 ? `${listboxId}-${activeIndex}` : undefined}
                value={searchQuery ?? ''}
                onChange={(e) => {
                  skipNextSuggestRef.current = false
                  onSearchChange?.(e.target.value)
                }}
                onFocus={() => {
                  setFocused(true)
                  if (suggestions.length > 0 && trimmedQuery) setDropdownOpen(true)
                  onSearchFocus?.()
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' && showSuggestions) {
                    e.preventDefault()
                    setActiveIndex((i) => (i + 1) % suggestions.length)
                    return
                  }
                  if (e.key === 'ArrowUp' && showSuggestions) {
                    e.preventDefault()
                    setActiveIndex((i) => (i <= 0 ? suggestions.length - 1 : i - 1))
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (showSuggestions && activeIndex >= 0 && suggestions[activeIndex]) {
                      pickSuggestion(suggestions[activeIndex])
                    } else {
                      submitCurrent()
                    }
                    return
                  }
                  if (e.key === 'Escape') {
                    if (showSuggestions) {
                      e.preventDefault()
                      setDropdownOpen(false)
                      setActiveIndex(-1)
                      return
                    }
                    if (searchQuery) {
                      e.preventDefault()
                      onSearchChange?.('')
                    }
                  }
                }}
                placeholder={searchMode === 'youtube' ? t('Search YouTube') : t('Search')}
                aria-label={t('Search')}
                className="flex-1 min-w-0 bg-transparent pl-2 sm:pl-3.5 pr-1 sm:pr-2 py-1.5 text-sm text-white placeholder-shade-71 outline-none"
              />
              {onScopeToggle && searchMode === 'feed' && (
                /* One button, two states — the same words either way, because
                   what it does never changes. Lit means the search is confined to
                   the channel on screen; clicking it again widens back out. */
                <button
                  onClick={onScopeToggle}
                  aria-pressed={scoped}
                  aria-label={t('Search only {scope}', { scope: scopeLabel.replace(/^In /, '') })}
                  title={t('Search only {scope}', { scope: scopeLabel.replace(/^In /, '') })}
                  className={`flex items-center gap-1 mr-1 px-1.5 py-1.5 sm:pr-2 sm:py-0.5 rounded-full text-xs transition-colors flex-shrink-0 ${
                    scoped
                      ? 'bg-white text-black font-medium'
                      : 'bg-shade-27 text-shade-aa hover:text-white hover:bg-shade-3a'
                  }`}
                >
                  <svg
                    className={`hidden w-3 h-3 transition-opacity sm:block ${scoped ? 'opacity-100' : 'opacity-0'}`}
                    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3}
                    aria-hidden="true"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                  </svg>
                  {/* On a phone the words would push the box over the bell: a funnel
                      instead, lit when the search is confined. */}
                  <svg className="h-4 w-4 sm:hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4 5h16l-6 7.5V19l-4-2v-4.5L4 5z" />
                  </svg>
                  <span className="hidden sm:inline">{scopeLabel}</span>
                </button>
              )}
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    setDropdownOpen(false)
                    setActiveIndex(-1)
                    onSearchChange?.('')
                  }}
                  aria-label={t('Clear search')}
                  className="px-2.5 py-2 text-shade-aa hover:text-white"
                >
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              ) : (
                <span className="px-2 sm:px-3 text-shade-99">
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M17 10a7 7 0 11-14 0 7 7 0 0114 0z" />
                  </svg>
                </span>
              )}
            </div>

            {showSuggestions && (
              <ul
                id={listboxId}
                role="listbox"
                aria-label={t('Search suggestions')}
                className="absolute left-0 right-0 top-full mt-1.5 z-50 rounded-2xl bg-shade-1e border border-shade-30 py-1.5 shadow-2xl overflow-hidden"
              >
                {suggestions.map((item, i) => {
                  const active = i === activeIndex
                  const lowerItem = item.toLowerCase()
                  const lowerQuery = trimmedQuery.toLowerCase()
                  const hasPrefix = lowerQuery.length > 0 && lowerItem.startsWith(lowerQuery)
                  return (
                    <li
                      key={item}
                      id={`${listboxId}-${i}`}
                      role="option"
                      aria-label={item}
                      aria-selected={active}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setActiveIndex(i)}
                      onClick={() => pickSuggestion(item)}
                      className={`flex items-center gap-3 px-4 py-2 text-sm cursor-pointer transition-colors ${
                        active ? 'bg-shade-30 text-white' : 'text-shade-dd hover:bg-shade-27'
                      }`}
                    >
                      <svg
                        className="w-4 h-4 text-shade-99 flex-shrink-0"
                        viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
                        aria-hidden="true"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M17 10a7 7 0 11-14 0 7 7 0 0114 0z" />
                      </svg>
                      <span className="truncate">
                        {hasPrefix ? (
                          <>
                            <span>{item.slice(0, trimmedQuery.length)}</span>
                            <strong className="font-semibold text-white">{item.slice(trimmedQuery.length)}</strong>
                          </>
                        ) : (
                          item
                        )}
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>

        {/* Right: the bell — on every page, because background work can finish
            while you are on any of them — plus the page's own action, which
            today only the Imported page has. */}
        <div className="flex items-center gap-1 pl-0 pr-2 sm:px-4 flex-shrink-0">
          {onImport && (
            <button
              onClick={onImport}
              className="flex items-center gap-1.5 rounded-full bg-shade-27 px-3 py-1.5 text-sm text-white transition-colors hover:bg-shade-3a"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 5v14m-7-7h14" />
              </svg>
              <span className="hidden sm:inline">{t('Import')}</span>
            </button>
          )}
          <NotificationBell />
        </div>
      </div>

      {/* Row 2: filter/sort controls — all widths */}
      {controls && (
        <div className="px-4 pb-2">
          {controls}
        </div>
      )}
    </header>
  )
}
