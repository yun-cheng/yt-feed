import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '../lib/api'
import People from './People'
import PageDefaultsEditor from './PageDefaultsEditor'
import SpeedsEditor from './SpeedsEditor'
import SpeedKeysEditor from './SpeedKeysEditor'
import ShortcutsEditor from './ShortcutsEditor'
import SecretField, { type SecretView } from './SecretField'
import SyncSignIn from './SyncSignIn'
import ConnectYouTube from './ConnectYouTube'
import ApiUsage from './ApiUsage'
import Backups from './Backups'
import { SETTINGS_SAVED } from '../lib/syncAdmin'
import type { PageDefaultOverrides } from '../lib/pageDefaults'
import { setCaptionDefaults } from '../lib/captionDefaults'
import { setCaptionMemory } from '../lib/channelCaptions'
import { setAudioLangDefault, setAudioMemory } from '../lib/audioLang'
import { setSpeedDefaults } from '../lib/playbackSpeeds'
import { setShortcutOverrides } from '../lib/shortcuts'
import { setSpeedKeys } from '../lib/speedKeys'
import { setVideoPanelDefault } from '../lib/videoPanel'
import { setThemeSetting } from '../lib/theme'
import { locale, setLangSetting, setTranslateSetting, t } from '../lib/i18n'
import { timeAgo } from '../lib/time'
import { TITLE_RANK, useDocumentTitle } from '../lib/title'
import AppVersion from './AppVersion'

type SettingSpec = {
  key: string
  type: string
  label: string
  description: string
  group: string
  /** "user" (yours) or "app" (the machine's — see the badge below). */
  scope?: string
  /** Optional endpoint returning `{text}` — a live line under the description. */
  status?: string
  /** For type "choice": the allowed values, in menu order. */
  options?: { value: string; label: string }[]
  /** For type "secret": a textarea rather than a one-line input. */
  multiline?: boolean
  placeholder?: string
  /** Whether `POST /api/settings/test/{key}` can check this one. */
  testable?: boolean
}

/**
 * A setting's live status line, if it declares one. Kept generic: the page
 * knows a setting may have something current to say, not what any particular
 * setting says.
 */
type StatusPart = { text: string; vars: Record<string, string | number | { at: number | null }> }

/** One sentence of a status line (backend/app/statusline.py) in this language. */
function sentence({ text, vars }: StatusPart): string {
  return t(text, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k,
    typeof v === 'number' ? v.toLocaleString(locale())
      : typeof v === 'string' ? v
        : v.at === null ? '—' : timeAgo(new Date(v.at * 1000).toISOString()).toLowerCase()])))
}

function StatusLine({ path, refreshKey }: { path: string; refreshKey: unknown }) {
  const [text, setText] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    apiFetch(path, { quiet: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live) setText(d?.parts ? d.parts.map(sentence).join(d.sep ?? ' ') : d?.text ?? null) })
      .catch(() => { if (live) setText(null) })
    return () => { live = false }
  }, [path, refreshKey])

  if (!text) return null
  return <p className="mt-1.5 text-xs text-shade-aa">{text}</p>
}

type SettingsResponse = {
  settings: SettingSpec[]
  values: Record<string, unknown>
  /** You run this install. Only then are the keys (Sync, Services) and People here. */
  owner?: boolean
}

/** App dispatches this when the sidebar opens Settings, which is its top layer. */
export const SETTINGS_NAVIGATED = 'ytfeed:settings-navigated'

const sectionFromPath = () => window.location.pathname.match(/^\/settings\/([a-z-]+)/)?.[1] ?? ''

type Section = { id: string; title: string; groups: string[]; people?: boolean; extension?: boolean; youtube?: boolean; usage?: boolean; backups?: boolean }

// The order of the first layer: your own preferences, then what's the owner's.
const ORDER = ['Appearance', 'Language', 'Player', 'Pages', 'Library', 'Sync', 'Services']

/**
 * Settings as layers, the way a phone's are: a list of sections, each its own
 * page at /settings/<section>. One section per group of the spec, so a new
 * group gets a row without this being touched.
 */
function sectionsFor(groups: string[], owner: boolean): Section[] {
  const ordered = [...ORDER.filter((g) => groups.includes(g)), ...groups.filter((g) => !ORDER.includes(g))]
  const list: Section[] = ordered.map((g) => ({
    id: g.toLowerCase().replace(/[^a-z]+/g, '-'), title: g, groups: [g],
    // The extension's key sits with the setting the extension is for.
    extension: g === 'Library',
    // YouTube comes through the sync server, so it's offered beside it.
    youtube: g === 'Sync',
  }))
  if (owner) {
    list.push({ id: 'backups', title: 'Backups', groups: [], backups: true })
    list.push({ id: 'api-usage', title: 'API usage', groups: [], usage: true })
    list.push({ id: 'people', title: 'People', groups: [], people: true })
  }
  return list
}

/**
 * The extension's credential.
 *
 * The extension normally takes this for itself: its content script runs on THIS
 * page, where a request to the API is same-origin and carries the session, so
 * simply opening the app tells it whose account it belongs to. Shown here for
 * the cases that can't reach — an app served from something other than
 * localhost, or a second browser you want to point at this account by hand.
 *
 * Shown rather than hidden: anyone who can read this page is already signed in
 * as its owner, so there is nothing here they don't already have.
 */
function ExtensionKey() {
  const [key, setKey] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let live = true
    apiFetch('/api/auth/api-key', { quiet: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live) setKey(d?.api_key ?? null) })
      .catch(() => { if (live) setKey(null) })
    return () => { live = false }
  }, [])

  if (!key) return null

  return (
    <section className="mb-8">
      <h3 className="mb-3 text-xs font-medium uppercase tracking-wide text-shade-99">
        {t('Extension')}
      </h3>
      <div className="min-w-0">
        <label className="text-sm font-medium text-white">{t('Your API key')}</label>
        <p className="mt-0.5 text-xs leading-relaxed text-shade-99">
          {t('The extension picks this up on its own the moment you open the app, so you usually never need it. Paste it into the extension’s options only when it can’t — on an app address other than localhost, say. It tells the extension whose history to record into and whose Watch Later to save to, so treat it like a password.')}
        </p>
        <div className="mt-2 flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-lg border border-shade-3f bg-shade-1c px-3 py-2 font-mono text-xs text-shade-dd">
            {key}
          </code>
          <button
            onClick={() => {
              navigator.clipboard.writeText(key)
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            }}
            className="flex-shrink-0 cursor-pointer rounded-full bg-white px-4 py-2 text-xs font-medium text-black"
          >
            {copied ? t('Copied') : t('Copy')}
          </button>
        </div>
      </div>
    </section>
  )
}

/** A setting with a fixed set of answers. Labels arrive in English from the spec. */
function Choice({ label, value, options, busy, onChange }: {
  label: string; value: string; options: { value: string; label: string }[]; busy: boolean; onChange: (v: string) => void
}) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={busy}
      onChange={(e) => onChange(e.target.value)}
      className="w-full cursor-pointer rounded-lg border border-shade-3f bg-shade-1c px-3 py-1.5 text-sm text-white disabled:opacity-50 sm:w-auto sm:flex-shrink-0"
    >
      {options.map((o) => <option key={o.value} value={o.value}>{t(o.label)}</option>)}
    </select>
  )
}

function Toggle({ label, on, busy, onChange }: { label: string; on: boolean; busy: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-label={label}
      aria-checked={on}
      disabled={busy}
      onClick={() => onChange(!on)}
      className={`relative h-6 w-11 flex-shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 ${
        on ? 'bg-white' : 'bg-shade-3f'
      }`}
    >
      <span
        className={`absolute top-0.5 h-5 w-5 rounded-full transition-all ${
          on ? 'left-[22px] bg-black' : 'left-0.5 bg-shade-88'
        }`}
      />
    </button>
  )
}

/**
 * Settings, rendered from the spec the API serves rather than from a form
 * written here. Adding a setting is one entry in the backend's SPEC — this page
 * grows a control for it without being touched, which is the whole point of
 * having a page rather than another .env line.
 */
type PageProps = {
  // Page defaults take effect in the running app the moment they're saved,
  // not on the next reload — App owns the views they reset.
  onPageDefaultsChange?: (overrides: PageDefaultOverrides) => void
}

export default function SettingsPage({ onPageDefaultsChange }: PageProps = {}) {
  const [data, setData] = useState<SettingsResponse | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sectionId, setSectionId] = useState(sectionFromPath)

  useEffect(() => {
    const follow = () => setSectionId(sectionFromPath())
    window.addEventListener('popstate', follow)
    window.addEventListener(SETTINGS_NAVIGATED, follow)
    return () => {
      window.removeEventListener('popstate', follow)
      window.removeEventListener(SETTINGS_NAVIGATED, follow)
    }
  }, [])

  const open = (id: string) => {
    history.pushState({ settingsLayer: true }, '', `/settings/${id}`)
    setSectionId(id)
    window.scrollTo?.(0, 0)
  }
  // Back the way you came when you came from the list; straight to it when
  // the section was opened from a link.
  const back = () => {
    if ((history.state as { settingsLayer?: boolean } | null)?.settingsLayer) history.back()
    else { history.replaceState(null, '', '/settings'); setSectionId('') }
  }

  const [loads, setLoads] = useState(0)
  useEffect(() => {
    let live = true
    apiFetch('/api/settings')
      .then((r) => r.json())
      .then((d: SettingsResponse) => { if (live) setData(d) })
      .catch(() => { if (live) setError(t('Could not load settings.')) })
    return () => { live = false }
  }, [loads])

  const update = useCallback(async (key: string, value: unknown): Promise<boolean> => {
    setBusy(key)
    setError(null)
    // Optimistic: a toggle that waits for a round-trip feels broken, and the
    // response replaces this wholesale anyway.
    setData((d) => (d ? { ...d, values: { ...d.values, [key]: value } } : d))
    try {
      const res = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: { [key]: value } }),
      })
      if (!res.ok) throw new Error()
      const next: SettingsResponse = await res.json()
      // Settings the running app reads outside this page take effect now.
      // The language last: it remounts the app, this page included.
      setCaptionDefaults(next.values)
      setCaptionMemory(next.values.caption_memory)
      setAudioLangDefault(next.values)
      setAudioMemory(next.values.audio_memory)
      setSpeedDefaults(next.values.playback_speeds)
      setShortcutOverrides(next.values.shortcuts)
      setSpeedKeys(next.values.speed_keys)
      setVideoPanelDefault(next.values.video_panel_tab)
      setTranslateSetting(next.values.translate_lang)
      setThemeSetting(next.values.theme)
      setData(next)
      window.dispatchEvent(new Event(SETTINGS_SAVED))
      if (key === 'app_language') setLangSetting(next.values.app_language)
      return true
    } catch {
      setError(t('Could not save that. Reloading the page will show what stuck.'))
      return false
    } finally {
      setBusy(null)
    }
  }, [])

  // Each section names its own tab.
  const titled = data && sectionsFor([...new Set(data.settings.map((s) => s.group))], data.owner !== false)
    .find((s) => s.id === sectionId)?.title
  useDocumentTitle(titled && t(titled), TITLE_RANK.item)

  if (error && !data) {
    return <div className="px-6 py-8 text-sm text-shade-aa">{error}</div>
  }
  if (!data) {
    return <div className="px-6 py-8 text-sm text-shade-99">{t('Loading…')}</div>
  }

  const sections = sectionsFor([...new Set(data.settings.map((s) => s.group))], data.owner !== false)
  const section = sections.find((s) => s.id === sectionId)

  if (!section) {
    return (
      <div className="px-6 py-4 max-w-2xl">
        <h2 className="text-xl font-bold text-white mb-6">{t('Settings')}</h2>
        <div className="flex flex-col divide-y divide-shade-22 overflow-hidden rounded-xl border border-shade-2a">
          {sections.map((sec) => {
            const labels = data.settings.filter((s) => sec.groups.includes(s.group)).map((s) => t(s.label))
            if (sec.extension) labels.push(t('Your API key'))
            if (sec.backups) labels.push(t('Daily copies of your library, and going back to one'))
            if (sec.usage) labels.push(t('YouTube Data API'), t('AI (OpenRouter)'))
            return (
              <button
                key={sec.id}
                onClick={() => open(sec.id)}
                className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left hover:bg-shade-1a"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-white">{t(sec.title)}</span>
                  {labels.length > 0 && (
                    <span className="block truncate text-xs text-shade-99">{labels.join(' · ')}</span>
                  )}
                </span>
                <span aria-hidden className="text-lg text-shade-99">›</span>
              </button>
            )
          })}
        </div>
        <AppVersion />
      </div>
    )
  }

  return (
    <div className="px-6 py-4 max-w-2xl">
      <button
        onClick={back}
        className="-ml-2 -mt-2 mb-0.5 cursor-pointer px-2 py-2 text-sm text-shade-aa hover:text-white"
      >
        ‹ {t('Settings')}
      </button>
      <h2 className="text-xl font-bold text-white mb-6">{t(section.title)}</h2>

      {error && (
        <div className="mb-4 rounded-lg border border-tint-5c2b2b bg-tint-2a1a1a px-3 py-2 text-xs text-tint-e0a0a0">
          {error}
        </div>
      )}

      {section.groups.length > 0 && (
          <div className="mb-8 flex flex-col gap-4">
            {data.settings.filter((s) => section.groups.includes(s.group)).map((spec) => (
              // Label and control side by side once there's room for both; on a
              // phone the control goes under its label instead. Side by side at
              // 375px, a wide menu ("The video's own language") leaves the text
              // column ~130px and every description wraps to six lines.
              <div key={spec.key} className="flex flex-col items-start gap-2 sm:flex-row sm:gap-4">
                {/* w-full because the stacked row aligns to `items-start`, which
                    would otherwise shrink this block to its longest line. */}
                <div className="w-full min-w-0 sm:flex-1">
                  <label className="text-sm font-medium text-white">
                    {t(spec.label)}
                    {spec.scope === 'app' && spec.type !== 'secret' && (
                      // Some switches govern a shared resource — the archive
                      // fill spends one daily API quota for the whole machine —
                      // so changing them changes them for everybody. Worth
                      // saying before the click, not after.
                      <span className="ml-2 rounded-full border border-shade-3f px-1.5 py-0.5 align-middle text-[10px] font-normal uppercase tracking-wide text-shade-99">
                        {t('everyone')}
                      </span>
                    )}
                  </label>
                  <p className="mt-0.5 text-xs leading-relaxed text-shade-99">
                    {t(spec.description)}
                  </p>
                  {spec.status && (
                    <StatusLine path={spec.status} refreshKey={data.values[spec.key]} />
                  )}
                  {spec.type === 'speeds' && (
                    <SpeedsEditor
                      value={data.values[spec.key]}
                      onChange={(next) => update(spec.key, next)}
                    />
                  )}
                  {spec.type === 'speed_keys' && (
                    <SpeedKeysEditor
                      value={data.values[spec.key]}
                      onChange={(next) => update(spec.key, next)}
                    />
                  )}
                  {spec.type === 'shortcuts' && (
                    <ShortcutsEditor
                      value={(data.values[spec.key] ?? {}) as Record<string, string>}
                      onChange={(next) => update(spec.key, next)}
                    />
                  )}
                  {spec.type === 'page_defaults' && (
                    <PageDefaultsEditor
                      value={data.values[spec.key]}
                      onChange={(next) => {
                        void update(spec.key, next).then((ok) => { if (ok) onPageDefaultsChange?.(next) })
                      }}
                    />
                  )}
                  {spec.type === 'secret' && (
                    // Full width, under the description, rather than in the
                    // control column on the right: a key is ~40 characters and a
                    // cookie jar is a textarea, and neither fits where a toggle
                    // goes.
                    <SecretField
                      settingKey={spec.key}
                      label={t(spec.label)}
                      view={(data.values[spec.key] ?? {}) as SecretView}
                      multiline={spec.multiline}
                      placeholder={spec.placeholder && t(spec.placeholder)}
                      testable={spec.testable}
                      busy={busy === spec.key}
                      onSave={(v) => update(spec.key, v)}
                    />
                  )}
                  {/* A friend's server: Google instead of a key to paste. */}
                  {spec.key === 'sync_key'
                    && (data.values.sync_url as SecretView | undefined)?.set
                    && !(data.values.sync_key as SecretView | undefined)?.set && (
                    <SyncSignIn onSignedIn={() => setLoads((n) => n + 1)} />
                  )}
                </div>
                {spec.type === 'choice' && spec.options && (
                  <Choice
                    label={t(spec.label)}
                    value={String(data.values[spec.key] ?? '')}
                    options={spec.options}
                    busy={busy === spec.key}
                    onChange={(v) => update(spec.key, v)}
                  />
                )}
                {spec.type === 'bool' && (
                  <Toggle
                    label={t(spec.label)}
                    on={Boolean(data.values[spec.key])}
                    busy={busy === spec.key}
                    onChange={(v) => update(spec.key, v)}
                  />
                )}
              </div>
            ))}
          </div>
      )}

      {section.usage && <ApiUsage />}
      {section.backups && <Backups />}
      {section.people && <People bare />}
      {section.extension && <ExtensionKey />}
      {section.youtube && <ConnectYouTube heading />}
    </div>
  )
}
