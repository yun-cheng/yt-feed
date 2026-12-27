import { useEffect, useState } from 'react'
import type { TagInfo, LabelCount } from '../App'
import { WATCH_STATUSES, VIDEO_LENGTHS, isExcluded, tagName } from '../App'
import { desktopApp, type UpdateState } from '../lib/desktopApp'
import type { Preset } from '../lib/presets'
import { t } from '../lib/i18n'
import { useSyncAdmin } from '../lib/syncAdmin'

type Props = {
  tags: TagInfo[]
  selectedTags: string[]
  onToggleTag: (tag: string) => void
  // The other half of a split chip: its body says "only this", this says "not
  // this". A second hit zone rather than a second click on the first, so
  // neither meaning is reached by cycling past the other.
  onExcludeTag?: (tag: string) => void
  onSetTags: (tags: string[]) => void
  page: 'feed' | 'youtubehome' | 'channels' | 'channel' | 'watchlater' | 'liked' | 'summaries' | 'downloads' | 'search' | 'playlists' | 'playlist' | 'imported' | 'history' | 'local' | 'localfolder' | 'settings' | 'admin'
  onPageChange: (p: 'feed' | 'youtubehome' | 'channels' | 'channel' | 'watchlater' | 'liked' | 'summaries' | 'downloads' | 'playlists' | 'imported' | 'history' | 'local' | 'settings' | 'admin') => void
  onHome: () => void
  onToggleCollapse: () => void
  onClearFilter: () => void
  collapsed: boolean
  watchLaterCount?: number
  likedCount?: number
  summariesCount?: number
  downloadsCount?: number
  playlistsCount?: number
  importedCount?: number
  localFoldersCount?: number
  tagFilteredCounts?: Map<string, number> | null
  // Watch-status filter: which of unwatched / in progress / watched to show.
  watchStatuses?: string[]
  onToggleWatchStatus?: (value: string) => void
  // Which statuses this page can offer — History drops 'unwatched', which has
  // nothing to match on a list of things you've started.
  watchStatusOptions?: readonly { value: string; label: string; icon: string }[]
  // Which sections this page can actually use (App's `pageFilters`). A control
  // that can't change what you're looking at isn't rendered at all — the watch
  // status has nothing to filter on a list of channels, and imported videos come
  // from channels you don't follow, so no tag ever matches them.
  filters?: { watchStatus: boolean; tags: boolean; hidden: boolean; contentMode: boolean; summarised: boolean; length: boolean }
  // Length filter: which of the runtime buckets to show. Multi-select like the
  // watch statuses, and read the same way — none chosen (or all of them) is no
  // filter, not an empty page.
  lengths?: string[]
  onToggleLength?: (value: string) => void
  // "Summarised only": narrow the list to videos you've had a summary written
  // for. One direction on purpose — "not summarised" is nearly every video
  // there is, which narrows nothing.
  summarisedOnly?: boolean
  onToggleSummarised?: () => void
  // Saved filter presets: the whole sidebar selection, named. Page-agnostic on
  // purpose — see lib/presets.ts.
  presets?: Preset[]
  activePresetId?: number | null
  // Null when the current selection is empty: a preset of nothing is the Clear
  // button, and there's nothing to name.
  onSavePreset?: ((name: string) => void) | null
  onApplyPreset?: (p: Preset) => void
  onDeletePreset?: (id: number) => void
  hiddenCount?: number
  showHidden?: boolean
  onToggleShowHidden?: () => void
  // Channel-page mode: replace the global taxonomy with this channel's own
  // video-title labels (see ChannelPage). Single-select filtering.
  channelMode?: boolean
  channelLabels?: LabelCount[] | null
  channelLabelsBuilding?: boolean
  channelHasTopics?: boolean
  // Off for a channel you don't follow, which has none to list.
  channelTopics?: boolean
  selectedLabel?: string | null
  onToggleLabel?: (label: string) => void
}

// Sidebar sections, in render order. Keys match the `group` field the backend
// taxonomy assigns (app/routers/tags.py); a group with no matching tags is
// skipped, so this can list every section the taxonomy defines.
//
// Language leads (it cuts across everything), then the rest run chill → serious.
const GROUP_ORDER = [
  { key: 'Language', icon: '🌐' },
  { key: 'Entertainment', icon: '🎬' },
  { key: 'Music', icon: '🎵' },
  { key: 'Gaming', icon: '🎮' },
  { key: 'Sports', icon: '🏅' },
  { key: 'Lifestyle', icon: '☕' },
  { key: 'Tech', icon: '💻' },
  { key: 'Knowledge', icon: '📚' },
  { key: 'Society', icon: '🏛️' },
  { key: 'Other', icon: '🏷️' },
]

const HomeIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor">
    <path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>
  </svg>
)

const YouTubeHomeIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" d="M3 10.5L12 3l9 7.5M5 9.5V19a1.5 1.5 0 001.5 1.5h11A1.5 1.5 0 0019 19V9.5"/>
    <path fill="currentColor" stroke="none" d="M10.2 11.4v5.2l4.5-2.6-4.5-2.6z"/>
  </svg>
)

const ChannelsIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor">
    <path d="M21 3H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h5v2h8v-2h5c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 14H3V5h18v12z"/>
  </svg>
)

const WatchLaterIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor">
    <path d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z"/>
  </svg>
)

const DownloadsIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor">
    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
  </svg>
)

const HistoryIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 2m6-2a9 9 0 11-18 0 9 9 0 0118 0z"/>
  </svg>
)

const SummariesIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l1.6 3.8L17.4 8.4l-3.8 1.6L12 13.8l-1.6-3.8-3.8-1.6 3.8-1.6L12 3z" />
    <path strokeLinecap="round" strokeLinejoin="round" d="M5 17h14M5 20.5h9" />
  </svg>
)

const SettingsIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"/>
    <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/>
  </svg>
)

const AdminIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z"/>
    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4"/>
  </svg>
)

const ImportedIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M12 15V3m0 12l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2"/>
  </svg>
)

const LocalIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/>
  </svg>
)

const PlaylistsIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor">
    <path d="M3 10h11v2H3v-2zm0-4h11v2H3V6zm0 8h7v2H3v-2zm13-1v8l6-4-6-4z"/>
  </svg>
)

const LikedIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M14 9V5a3 3 0 00-3-3l-4 9v11h11.28a2 2 0 002-1.7l1.38-9a2 2 0 00-2-2.3H14zM7 22H4a2 2 0 01-2-2v-7a2 2 0 012-2h3" />
  </svg>
)

const HamburgerButton = ({ onClick, className = '' }: { onClick: () => void; className?: string }) => (
  <button
    onClick={onClick}
    className={`text-shade-aa hover:text-white transition-colors flex-shrink-0 ${className}`}
    aria-label={t('Toggle sidebar')}
  >
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  </button>
)

// The same mark as the browser tab's icon (public/favicon.svg), so change the
// two together. Not YouTube's red, so this tab doesn't pass for one of theirs.
const LOGO_COLOR = '#34d399'

const LogoMark = () => (
  <svg className="w-6 h-6 flex-shrink-0" viewBox="0 0 24 24">
    <path fill="#000" d="M9 16V8l8 4-8 4z"/>
    <path fill={LOGO_COLOR} d="M19.615 3.184c-3.604-.246-11.631-.245-15.23 0C.488 3.45.029 5.804 0 12c.029 6.185.484 8.549 4.385 8.816 3.6.245 11.626.246 15.23 0C23.512 20.55 23.971 18.196 24 12c-.029-6.185-.484-8.549-4.385-8.816zM9 16V8l8 4-8 4z"/>
  </svg>
)

const EyeIcon = () => (
  <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
  </svg>
)

// Watch-status chips. Shown on the taxonomy sidebar AND the channel page (which
// otherwise swaps the global taxonomy out) — filtering by what you've already
// seen is just as useful inside one channel. Renders nothing without a handler.
const WatchStatusSection = ({
  options,
  selected = [],
  onToggle,
}: {
  options: readonly { value: string; label: string; icon: string }[]
  selected?: string[]
  onToggle?: (value: string) => void
}) => {
  if (!onToggle) return null
  const allSelected = options.every(w => selected.includes(w.value))
  return (
    <div>
      <button
        onClick={() => options.forEach(w => {
          if (allSelected || !selected.includes(w.value)) onToggle(w.value)
        })}
        className={`flex items-center gap-1.5 mb-2 text-xs uppercase tracking-wider font-medium w-full text-left transition-colors rounded px-1 py-0.5 -mx-1 cursor-pointer ${
          allSelected
            ? 'text-white hover:bg-shade-2a'
            : 'text-shade-99 hover:text-shade-cc hover:bg-shade-1e'
        }`}
      >
        <span>👁️</span>
        <span>{t('Watch status')}</span>
        <span className="ml-auto text-[10px] opacity-40 normal-case tracking-normal font-normal">
          {allSelected ? t('deselect all') : t('select all')}
        </span>
      </button>
      <div className="flex flex-wrap gap-1.5">
        {options.map((w) => {
          const active = selected.includes(w.value)
          return (
            <button
              key={w.value}
              onClick={() => onToggle(w.value)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-sm rounded-full transition-colors ${
                active
                  ? 'bg-white text-black font-medium'
                  : 'bg-shade-27 text-shade-dd hover:bg-shade-3a'
              }`}
            >
              <span>{w.icon}</span>
              <span>{t(w.label)}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

// Length chips. Deliberately the same shape as the watch statuses above: both
// answer "is this one for me right now", and a control that behaves the same
// should look the same.
const LengthSection = ({
  selected = [],
  onToggle,
}: {
  selected?: string[]
  onToggle?: (value: string) => void
}) => {
  if (!onToggle) return null
  const allSelected = VIDEO_LENGTHS.every(l => selected.includes(l.value))
  return (
    <div>
      <button
        onClick={() => VIDEO_LENGTHS.forEach(l => {
          if (allSelected || !selected.includes(l.value)) onToggle(l.value)
        })}
        className={`flex items-center gap-1.5 mb-2 text-xs uppercase tracking-wider font-medium w-full text-left transition-colors rounded px-1 py-0.5 -mx-1 cursor-pointer ${
          allSelected
            ? 'text-white hover:bg-shade-2a'
            : 'text-shade-99 hover:text-shade-cc hover:bg-shade-1e'
        }`}
      >
        <span>⏳</span>
        <span>{t('Length')}</span>
        <span className="ml-auto text-[10px] opacity-40 normal-case tracking-normal font-normal">
          {allSelected ? t('deselect all') : t('select all')}
        </span>
      </button>
      <div className="flex flex-wrap gap-1.5">
        {VIDEO_LENGTHS.map((l) => {
          const active = selected.includes(l.value)
          return (
            <button
              key={l.value}
              onClick={() => onToggle(l.value)}
              aria-pressed={active}
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-sm rounded-full transition-colors ${
                active
                  ? 'bg-white text-black font-medium'
                  : 'bg-shade-27 text-shade-dd hover:bg-shade-3a'
              }`}
            >
              <span>{l.icon}</span>
              <span>{t(l.label)}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

const ToggleSwitch = ({ on }: { on: boolean }) => (
  <span className={`relative inline-block w-9 h-5 rounded-full transition-colors flex-shrink-0 ${on ? 'bg-blue-500' : 'bg-shade-3f'}`}>
    <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${on ? 'translate-x-4' : ''}`} />
  </span>
)

// Summary chip. A section of one, rather than a fourth chip in the row above:
// it answers a different question from the watch statuses, and unlabelled it
// would read as one of them.
const SummarySection = ({ on, onToggle }: { on?: boolean; onToggle?: () => void }) => {
  if (!onToggle) return null
  return (
    <div>
      <div className="flex items-center gap-1.5 mb-2 text-xs uppercase tracking-wider font-medium text-shade-99 px-1 -mx-1">
        <span>📝</span>
        <span>{t('Summary')}</span>
      </div>
      <button
        onClick={onToggle}
        aria-pressed={!!on}
        className={`inline-flex items-center gap-1 px-2.5 py-1 text-sm rounded-full transition-colors ${
          on ? 'bg-white text-black font-medium' : 'bg-shade-27 text-shade-dd hover:bg-shade-3a'
        }`}
      >
        <span>📝</span>
        <span>{t('Summarised')}</span>
      </button>
    </div>
  )
}

// Saved presets. Sits above every other section because it's the shortcut past
// them: the chips below are how you build a selection, this is how you put one
// back on.
//
// Renders nothing when there's nothing to show AND nothing to save, so a
// sidebar that has never had a preset looks exactly as it did before.
const PresetSection = ({
  presets = [],
  activeId,
  onSave,
  onApply,
  onDelete,
}: {
  presets?: Preset[]
  activeId?: number | null
  onSave?: ((name: string) => void) | null
  onApply?: (p: Preset) => void
  onDelete?: (id: number) => void
}) => {
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')
  // The delete zone arms before it fires. Unlike a tag chip's second half,
  // which toggles, this one destroys something you named — one stray click
  // shouldn't be enough. Only the zone itself reddens: colouring the whole
  // chip would paint it in the excluded-tag palette, which in this sidebar
  // already means "not this" — a delete would read as a reverse-select.
  const [armed, setArmed] = useState<number | null>(null)

  if (!onApply || (presets.length === 0 && !onSave)) return null

  const trimmed = name.trim()
  const clash = presets.find(p => p.name === trimmed)
  const commit = () => {
    if (!trimmed || !onSave) return
    onSave(trimmed)
    setName('')
    setNaming(false)
  }

  return (
    <div>
      <div className="flex items-center gap-1.5 mb-2 text-xs uppercase tracking-wider font-medium text-shade-99 px-1 -mx-1">
        <span>🔖</span>
        <span>{t('Presets')}</span>
        {onSave && !naming && (
          <button
            onClick={() => { setNaming(true); setArmed(null) }}
            title={t('Save the current filters as a preset')}
            className="ml-auto text-[10px] opacity-40 normal-case tracking-normal font-normal hover:opacity-100 transition-opacity cursor-pointer"
          >
            {t('save current')}
          </button>
        )}
      </div>

      {naming && (
        <div className="mb-2">
          <input
            autoFocus
            value={name}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') commit()
              if (e.key === 'Escape') { setName(''); setNaming(false) }
            }}
            placeholder={t('Name these filters')}
            aria-label={t('Preset name')}
            maxLength={60}
            className="w-full px-2 py-1 text-sm rounded bg-shade-12 border border-shade-3a text-shade-dd placeholder-shade-55 focus:outline-none focus:border-shade-66"
          />
          {/* Saving under a name you already used replaces that preset — said
              here rather than discovered afterwards. */}
          {clash && (
            <div className="mt-1 text-[10px] text-amber-400/80">
              {t('Replaces the preset you saved under this name')}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-1.5">
        {presets.map((p) => {
          const active = p.id === activeId
          const arming = armed === p.id
          return (
            <span
              key={p.id}
              className={`inline-flex items-center rounded-full text-sm transition-colors ${
                active ? 'bg-white text-black font-medium' : 'bg-shade-27 text-shade-dd'
              }`}
            >
              <button
                onClick={() => { setArmed(null); onApply(p) }}
                data-active={active ? 'on' : 'off'}
                title={active ? t('Clear “{name}”', { name: p.name }) : t('Filter by “{name}”', { name: p.name })}
                aria-pressed={active}
                className={`inline-flex items-center gap-1 rounded-l-full py-1 pl-2.5 pr-2 transition-colors ${
                  active ? 'hover:bg-black/10' : 'hover:bg-white/10'
                }`}
              >
                <span>{p.name}</span>
              </button>
              <button
                onClick={() => {
                  if (arming) { onDelete?.(p.id); setArmed(null) } else setArmed(p.id)
                }}
                onBlur={() => setArmed(cur => (cur === p.id ? null : cur))}
                data-armed={arming ? 'on' : 'off'}
                title={arming ? t('Click again to delete “{name}”', { name: p.name }) : t('Delete “{name}”', { name: p.name })}
                aria-label={arming ? t('Confirm deleting {name}', { name: p.name }) : t('Delete {name}', { name: p.name })}
                className={`rounded-r-full border-l px-1.5 py-1 leading-none transition-colors ${
                  arming
                    ? 'border-red-500 bg-red-600 text-white text-[11px]'
                    : active
                      ? 'border-black/15 text-black/60 hover:bg-black/10 hover:text-black'
                      : 'border-shade-3a text-shade-99 hover:bg-white/10 hover:text-shade-dd'
                }`}
              >
                {arming ? 'delete?' : '×'}
              </button>
            </span>
          )
        })}
      </div>
    </div>
  )
}

const ALL_FILTERS = { watchStatus: true, tags: true, hidden: true, contentMode: true, summarised: true, length: true }

export default function Sidebar({ tags, selectedTags, onToggleTag, onExcludeTag, onSetTags, page, onPageChange, onHome, onToggleCollapse, onClearFilter, collapsed, watchLaterCount, likedCount, summariesCount, downloadsCount, playlistsCount, importedCount, localFoldersCount, watchStatuses, onToggleWatchStatus, watchStatusOptions = WATCH_STATUSES, tagFilteredCounts, filters = ALL_FILTERS, lengths, onToggleLength, presets, activePresetId, onSavePreset, onApplyPreset, onDeletePreset, hiddenCount, showHidden, onToggleShowHidden, summarisedOnly, onToggleSummarised, channelMode, channelLabels, channelLabelsBuilding, channelHasTopics, channelTopics = true, selectedLabel, onToggleLabel }: Props) {
  const showHiddenToggle = filters.hidden && !!hiddenCount
  // Only where this app manages a sync server, for its owner.
  const admin = useSyncAdmin()
  // Mac app update status: show a badge on Settings when an update is ready or available.
  const [updateState, setUpdateState] = useState<UpdateState | null>(null)
  useEffect(() => {
    const app = desktopApp()
    if (!app) return
    let live = true
    let pushed = false
    app.info().then((i) => { if (live && !pushed) setUpdateState(i.updates) }).catch(() => {})
    const off = app.onUpdateState((s) => { pushed = true; if (live) setUpdateState(s) })
    return () => { live = false; off() }
  }, [])
  const hasAppUpdate = updateState?.phase === 'ready' || updateState?.phase === 'available'
  const grouped = new Map<string, TagInfo[]>()
  for (const tag of tags) {
    const g = tag.group || 'Other'
    if (!grouped.has(g)) grouped.set(g, [])
    grouped.get(g)!.push(tag)
  }

  if (collapsed) {
    return (
      <aside className="w-16 bg-shade-0f flex-shrink-0 flex flex-col h-full overflow-y-auto">
        {/* Menu toggle + logo */}
        <div className="sticky top-0 z-10 flex flex-col items-center pt-2 gap-1 flex-shrink-0 bg-shade-0f">
          <HamburgerButton onClick={onToggleCollapse} className="p-2" />
          <button
            onClick={onHome}
            className="flex items-center justify-center py-1 hover:opacity-80 transition-opacity"
            aria-label={t('My Feed')}
          >
            <LogoMark />
          </button>
        </div>
        <nav className="flex flex-col items-center pt-2 gap-1">
          <button
            onClick={() => onPageChange('feed')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors ${
              page === 'feed' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <HomeIcon />
            <span className="text-[10px]">{t('My Feed')}</span>
          </button>
          <button
            onClick={() => onPageChange('youtubehome')}
            aria-current={page === 'youtubehome' ? 'page' : undefined}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors ${
              page === 'youtubehome' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <YouTubeHomeIcon />
            <span className="text-[10px]">{t('YT Home')}</span>
          </button>
          <button
            onClick={() => onPageChange('channels')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors ${
              page === 'channels' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <ChannelsIcon />
            <span className="text-[10px]">{t('Channels')}</span>
          </button>
          <button
            onClick={() => onPageChange('watchlater')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors relative ${
              page === 'watchlater' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <WatchLaterIcon />
            <span className="text-[10px]">{t('Later')}</span>
            {!!watchLaterCount && (
              <span className="absolute top-2 right-2.5 text-[9px] bg-blue-500 text-white rounded-full w-4 h-4 flex items-center justify-center font-bold">
                {watchLaterCount > 9 ? '9+' : watchLaterCount}
              </span>
            )}
          </button>
          <button
            onClick={() => onPageChange('liked')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors relative ${
              page === 'liked' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <LikedIcon />
            <span className="text-[10px]">{t('Liked')}</span>
            {!!likedCount && (
              <span className="absolute top-2 right-2.5 text-[9px] bg-blue-500 text-white rounded-full w-4 h-4 flex items-center justify-center font-bold">
                {likedCount > 9 ? '9+' : likedCount}
              </span>
            )}
          </button>
          <button
            onClick={() => onPageChange('summaries')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors relative ${
              page === 'summaries' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <SummariesIcon />
            <span className="text-[10px]">{t('Summaries')}</span>
            {!!summariesCount && (
              <span className="absolute top-2 right-2.5 text-[9px] bg-blue-500 text-white rounded-full w-4 h-4 flex items-center justify-center font-bold">
                {summariesCount > 9 ? '9+' : summariesCount}
              </span>
            )}
          </button>
          <button
            onClick={() => onPageChange('downloads')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors relative ${
              page === 'downloads' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <DownloadsIcon />
            <span className="text-[10px]">{t('Downloads')}</span>
            {!!downloadsCount && (
              <span className="absolute top-2 right-2.5 text-[9px] bg-blue-500 text-white rounded-full w-4 h-4 flex items-center justify-center font-bold">
                {downloadsCount > 9 ? '9+' : downloadsCount}
              </span>
            )}
          </button>
          <button
            onClick={() => onPageChange('playlists')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors relative ${
              page === 'playlists' || page === 'playlist' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <PlaylistsIcon />
            <span className="text-[10px]">{t('Lists')}</span>
            {!!playlistsCount && (
              <span className="absolute top-2 right-2.5 text-[9px] bg-blue-500 text-white rounded-full w-4 h-4 flex items-center justify-center font-bold">
                {playlistsCount > 9 ? '9+' : playlistsCount}
              </span>
            )}
          </button>
          <button
            onClick={() => onPageChange('imported')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors relative ${
              page === 'imported' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <ImportedIcon />
            <span className="text-[10px]">{t('Imported')}</span>
            {!!importedCount && (
              <span className="absolute top-2 right-2.5 text-[9px] bg-blue-500 text-white rounded-full w-4 h-4 flex items-center justify-center font-bold">
                {importedCount > 9 ? '9+' : importedCount}
              </span>
            )}
          </button>
          <button
            onClick={() => onPageChange('local')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors relative ${
              page === 'local' || page === 'localfolder' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <LocalIcon />
            <span className="text-[10px]">{t('Local')}</span>
            {!!localFoldersCount && (
              <span className="absolute top-2 right-2.5 text-[9px] bg-blue-500 text-white rounded-full w-4 h-4 flex items-center justify-center font-bold">
                {localFoldersCount > 9 ? '9+' : localFoldersCount}
              </span>
            )}
          </button>
          <button
            onClick={() => onPageChange('history')}
            className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors ${
              page === 'history' ? 'text-white' : 'text-shade-99 hover:text-white'
            }`}
          >
            <HistoryIcon />
            <span className="text-[10px]">{t('History')}</span>
          </button>
          {showHiddenToggle && (
            <button
              onClick={onToggleShowHidden}
              title={showHidden ? t('Hiding hidden channels') : t('Show hidden channels')}
              className={`w-full flex flex-col items-center gap-0.5 py-3 transition-colors ${
                showHidden ? 'text-white' : 'text-shade-99 hover:text-white'
              }`}
            >
              <EyeIcon />
              <span className="text-[10px]">{t('Hidden')}</span>
            </button>
          )}
        </nav>
      </aside>
    )
  }

  return (
    // One scroll for the whole thing: the nav scrolls away with the filters
    // rather than holding the top and leaving them a strip below it. Only the
    // logo row stays, level with the top bar beside it.
    <aside className="w-60 bg-shade-0f flex-shrink-0 h-full overflow-y-auto">
      {/* Menu toggle + logo */}
      <div className="sticky top-0 z-10 flex items-center gap-3 px-4 h-14 bg-shade-0f">
        <HamburgerButton onClick={onToggleCollapse} className="hidden md:block" />
        <button
          onClick={onHome}
          className="flex items-center gap-2 hover:opacity-80 transition-opacity"
        >
          <LogoMark />
          <span className="text-base font-semibold tracking-tight text-white">{t('My Feed')}</span>
        </button>
      </div>

      {/* Nav. The only way to any page, so it shows at every width — on a
          phone it's in the drawer the top bar's menu button opens. */}
      <div className="py-2">
        <button
          onClick={() => onPageChange('feed')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'feed'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <HomeIcon />
          {t('My Feed')}
        </button>
        <button
          onClick={() => onPageChange('youtubehome')}
          aria-current={page === 'youtubehome' ? 'page' : undefined}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'youtubehome'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <YouTubeHomeIcon />
          {t('YouTube Home')}
        </button>
        <button
          onClick={() => onPageChange('channels')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'channels'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <ChannelsIcon />
          {t('Channels')}
        </button>
        <button
          onClick={() => onPageChange('watchlater')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'watchlater'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <WatchLaterIcon />
          {t('Watch Later')}
          {!!watchLaterCount && (
            <span className="ml-auto text-xs bg-shade-3a text-shade-aa rounded-full px-2 py-0.5 font-medium">
              {watchLaterCount}
            </span>
          )}
        </button>
        <button
          onClick={() => onPageChange('liked')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'liked'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <LikedIcon />
          {t('Liked')}
          {!!likedCount && (
            <span className="ml-auto text-xs bg-shade-3a text-shade-aa rounded-full px-2 py-0.5 font-medium">
              {likedCount}
            </span>
          )}
        </button>
        <button
          onClick={() => onPageChange('summaries')}
          aria-current={page === 'summaries' ? 'page' : undefined}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'summaries'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <SummariesIcon />
          {t('Summaries')}
          {!!summariesCount && (
            <span className="ml-auto text-xs bg-shade-3a text-shade-aa rounded-full px-2 py-0.5 font-medium">
              {summariesCount}
            </span>
          )}
        </button>
        <button
          onClick={() => onPageChange('downloads')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'downloads'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <DownloadsIcon />
          {t('Downloads')}
          {!!downloadsCount && (
            <span className="ml-auto text-xs bg-shade-3a text-shade-aa rounded-full px-2 py-0.5 font-medium">
              {downloadsCount}
            </span>
          )}
        </button>
        <button
          onClick={() => onPageChange('playlists')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'playlists' || page === 'playlist'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <PlaylistsIcon />
          {t('Playlists')}
          {!!playlistsCount && (
            <span className="ml-auto text-xs bg-shade-3a text-shade-aa rounded-full px-2 py-0.5 font-medium">
              {playlistsCount}
            </span>
          )}
        </button>
        <button
          onClick={() => onPageChange('imported')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'imported'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <ImportedIcon />
          {t('Imported')}
          {!!importedCount && (
            <span className="ml-auto text-xs bg-shade-3a text-shade-aa rounded-full px-2 py-0.5 font-medium">
              {importedCount}
            </span>
          )}
        </button>
        <button
          onClick={() => onPageChange('local')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'local' || page === 'localfolder'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <LocalIcon />
          {t('Local')}
          {!!localFoldersCount && (
            <span className="ml-auto text-xs bg-shade-3a text-shade-aa rounded-full px-2 py-0.5 font-medium">
              {localFoldersCount}
            </span>
          )}
        </button>
        <button
          onClick={() => onPageChange('history')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'history'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <HistoryIcon />
          {t('History')}
        </button>
        <button
          onClick={() => onPageChange('settings')}
          className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
            page === 'settings'
              ? 'bg-shade-27 text-white font-medium'
              : 'text-shade-aa hover:bg-shade-1a hover:text-white'
          }`}
        >
          <SettingsIcon />
          {t('Settings')}
          {hasAppUpdate && (
            <span
              title={updateState.name}
              className="ml-auto text-[11px] bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 rounded-full px-2 py-0.5 font-medium"
            >
              {t('Update')}
            </span>
          )}
        </button>
        {(admin.enabled || page === 'admin') && (
          <button
            onClick={() => onPageChange('admin')}
            className={`w-full flex items-center gap-4 px-4 py-2.5 text-sm transition-colors ${
              page === 'admin'
                ? 'bg-shade-27 text-white font-medium'
                : 'text-shade-aa hover:bg-shade-1a hover:text-white'
            }`}
          >
            <AdminIcon />
            {t('Admin')}
          </button>
        )}
      </div>

      <div className="border-t border-shade-27 mx-4" />

      {/* Channel page: this channel's own topic labels (drawn from video titles),
          replacing the global taxonomy, which is meaningless when already scoped
          to one channel. */}
      {channelMode ? (
        <div className="p-4 space-y-5">
          <PresetSection
            presets={presets}
            activeId={activePresetId}
            onSave={onSavePreset}
            onApply={onApplyPreset}
            onDelete={onDeletePreset}
          />
          {filters.watchStatus && (
            <WatchStatusSection
              options={watchStatusOptions}
              selected={watchStatuses}
              onToggle={onToggleWatchStatus}
            />
          )}
          {filters.length && (
            <LengthSection selected={lengths} onToggle={onToggleLength} />
          )}
          {filters.summarised && (
            <SummarySection on={summarisedOnly} onToggle={onToggleSummarised} />
          )}
          {channelTopics && <div>
          <div className="flex items-center gap-1.5 mb-3 text-xs uppercase tracking-wider font-medium text-shade-99">
            <span>🏷️</span>
            <span>{t('Topics')}</span>
            {!!selectedLabel && (
              <button
                onClick={() => onToggleLabel?.(selectedLabel)}
                className="ml-auto text-[10px] normal-case tracking-normal font-normal text-shade-99 hover:text-white"
              >
                {t('clear')}
              </button>
            )}
          </div>
          {channelLabels === null || channelLabels === undefined ? (
            <p className="text-xs text-shade-99 animate-pulse">
              {channelLabelsBuilding ? t('Finding topics…') : t('Loading…')}
            </p>
          ) : channelLabels.length === 0 ? (
            <p className="text-xs text-shade-99">
              {channelHasTopics ? t('No topics in this time range.') : t('No topics found for this channel.')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {channelLabels.map(({ name, count }) => {
                const active = selectedLabel === name
                return (
                  <button
                    key={name}
                    onClick={() => onToggleLabel?.(name)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 text-sm rounded-full transition-colors ${
                      active
                        ? 'bg-white text-black font-medium'
                        : 'bg-shade-27 text-shade-dd hover:bg-shade-3a'
                    }`}
                  >
                    <span>{name}</span>
                    <span className={`text-[10px] ${active ? 'text-black/60' : 'text-shade-99'}`}>
                      {count}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          </div>}
        </div>
      ) : (
      /* Tag groups */
      <div className="p-4 space-y-5">
        {showHiddenToggle && (
          <button
            onClick={onToggleShowHidden}
            className="w-full flex items-center gap-3 pb-4 border-b border-shade-27 text-left text-shade-aa hover:text-white transition-colors"
          >
            <ToggleSwitch on={!!showHidden} />
            <span className="text-sm">{t('Show hidden channels')}</span>
          </button>
        )}
        <PresetSection
          presets={presets}
          activeId={activePresetId}
          onSave={onSavePreset}
          onApply={onApplyPreset}
          onDelete={onDeletePreset}
        />
        {filters.watchStatus && (
          <WatchStatusSection
            options={watchStatusOptions}
            selected={watchStatuses}
            onToggle={onToggleWatchStatus}
          />
        )}
        {filters.length && (
          <LengthSection selected={lengths} onToggle={onToggleLength} />
        )}
        {filters.summarised && (
          <SummarySection on={summarisedOnly} onToggle={onToggleSummarised} />
        )}
        {filters.tags && GROUP_ORDER.map(({ key, icon }) => {
          const groupTags = grouped.get(key)
          if (!groupTags?.length) return null
          return (
            <div key={key}>
              {(() => {
                const groupNames = groupTags.map(t => t.name)
                // "All" means all of them selected FOR. A group where some are
                // crossed out isn't all-selected, and clearing drops both ways
                // of having chosen a tag.
                const allSelected = groupNames.every(n => selectedTags.includes(n))
                const withoutGroup = selectedTags.filter(t => !groupNames.includes(tagName(t)))
                const toggleGroup = () => {
                  onSetTags(allSelected ? withoutGroup : [...withoutGroup, ...groupNames])
                }
                return (
                  <button
                    onClick={toggleGroup}
                    className={`flex items-center gap-1.5 mb-2 text-xs uppercase tracking-wider font-medium w-full text-left transition-colors rounded px-1 py-0.5 -mx-1 cursor-pointer ${
                      allSelected
                        ? 'text-white hover:bg-shade-2a'
                        : 'text-shade-99 hover:text-shade-cc hover:bg-shade-1e'
                    }`}
                  >
                    <span>{icon}</span>
                    <span>{t(key)}</span>
                    <span className="ml-auto text-[10px] opacity-40 normal-case tracking-normal font-normal">
                      {allSelected ? t('deselect all') : t('select all')}
                    </span>
                  </button>
                )
              })()}
              <div className="flex flex-wrap gap-1.5">
                {groupTags.map((tag) => {
                  const active = selectedTags.includes(tag.name)
                  const excluded = selectedTags.some(t => isExcluded(t) && tagName(t) === tag.name)
                  const state = excluded ? 'excluded' : active ? 'on' : 'off'
                  const count = tagFilteredCounts
                    ? (tagFilteredCounts.get(tag.name) ?? 0)
                    : tag.channel_count
                  return (
                    // One pill, two hit zones. Deliberately NOT a 50/50 split:
                    // "only this" is the common action and keeps the big
                    // target, while the divider makes the seam something you
                    // can see rather than something you have to know about.
                    <span
                      key={tag.name}
                      className={`inline-flex items-center rounded-full text-sm transition-colors ${
                        excluded
                          ? 'bg-tint-5c2626 text-tint-ffc9c9 font-medium'
                          : active
                            ? 'bg-white text-black font-medium'
                            : 'bg-shade-27 text-shade-dd'
                      }`}
                    >
                      <button
                        onClick={() => onToggleTag(tag.name)}
                        data-state={state}
                        title={active ? t('Showing only {name} — click to clear', { name: tag.name }) : t('Show only {name}', { name: tag.name })}
                        className={`inline-flex items-center gap-1 rounded-l-full py-1 pl-2.5 pr-2 transition-colors ${
                          active ? 'hover:bg-black/10' : 'hover:bg-white/10'
                        }`}
                      >
                        <span>{tag.icon}</span>
                        {/* Struck through rather than relabelled "not chinese":
                            the chips wrap, and a name four characters longer
                            reflows the whole group. */}
                        <span className={excluded ? 'line-through decoration-2' : ''}>{tag.name}</span>
                        <span className={`text-[10px] ${
                          excluded ? 'text-white/60' : active ? 'text-black/60' : 'text-shade-99'
                        }`}>
                          {count}
                        </span>
                      </button>
                      <button
                        onClick={() => onExcludeTag?.(tag.name)}
                        data-exclude={excluded ? 'on' : 'off'}
                        title={excluded ? t('Hiding {name} — click to clear', { name: tag.name }) : t('Hide {name}', { name: tag.name })}
                        aria-label={excluded ? t('Stop hiding {name}', { name: tag.name }) : t('Hide {name}', { name: tag.name })}
                        className={`rounded-r-full border-l px-1.5 py-1 leading-none transition-colors ${
                          excluded
                            ? 'border-white/25 text-white hover:bg-white/10'
                            : active
                              ? 'border-black/15 text-black/60 hover:bg-black/10 hover:text-black'
                              : 'border-shade-3a text-shade-99 hover:bg-white/10 hover:text-shade-dd'
                        }`}
                      >
                        −
                      </button>
                    </span>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
      )}
    </aside>
  )
}
