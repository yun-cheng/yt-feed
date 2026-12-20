/**
 * Default audio track language (`audio_lang`) and per-channel audio memory
 * (`audio_memory`), mirroring `captionDefaults.ts` and `channelCaptions.ts`.
 *
 * `''` means the video's original audio track (avoiding YouTube's auto-dubbing).
 * A non-empty code (e.g. `'en'`, `'zh'`, `'ja'`) asks multi-audio videos to
 * switch to that language when offered.
 */
import { savePref } from './prefs'

export const CHANNEL_AUDIO_KEY = 'ytfeed:audio-channels' as const

export type AudioMemory = 'default' | 'channel'

let defaultLang = ''
let memory: AudioMemory = 'default'
const listeners = new Set<() => void>()

const str = (v: unknown) => (typeof v === 'string' ? v : '')

export function setAudioLangDefault(values: { audio_lang?: unknown } | undefined): void {
  defaultLang = str(values?.audio_lang)
  listeners.forEach((fn) => fn())
}

export function audioLangDefault(): string {
  return defaultLang
}

export function setAudioMemory(v: unknown): void {
  memory = v === 'channel' ? 'channel' : 'default'
  listeners.forEach((fn) => fn())
}

export function audioMemory(): AudioMemory {
  return memory
}

export function onAudioSettingsChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

function readAll(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(CHANNEL_AUDIO_KEY) || '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

/** Remembered audio language for a channel (`''` = original), or null if unset / memory off. */
export function loadChannelAudioLang(channelId: string): string | null {
  if (memory !== 'channel' || !channelId) return null
  const all = readAll()
  return typeof all[channelId] === 'string' ? all[channelId] : null
}

/** Remember a channel's chosen audio language when `audio_memory === 'channel'`. */
export function saveChannelAudioLang(channelId: string, lang: string): void {
  if (memory !== 'channel' || !channelId) return
  const all = readAll()
  all[channelId] = lang
  savePref(CHANNEL_AUDIO_KEY, JSON.stringify(all))
}

/** Resolve the preferred audio language for a video (channel memory wins over default). */
export function resolvedAudioLang(channelId?: string | null): string {
  if (channelId) {
    const remembered = loadChannelAudioLang(channelId)
    if (remembered !== null) return remembered
  }
  return defaultLang
}

/** Collapse a BCP-47 track code (e.g. "en-US", "zh-Hant") to its short base code ("en", "zh"). */
export function baseAudioLang(lang: string): string {
  return (lang || '').trim().toLowerCase().split(/[-_]/)[0] || ''
}

export type AudioTrackLike = {
  id: string
  lang: string
  name: string
  isDefault: boolean
  isOriginal: boolean
  isAutoDubbed: boolean
}

/** Pick the best matching track from a list for a preferred language ('' = original). */
export function pickPreferredAudioTrack<T extends AudioTrackLike>(tracks: T[], preferredLang: string): T | null {
  if (!tracks.length) return null
  const pickOriginal = () =>
    tracks.find((tr) => tr.isOriginal && !tr.isAutoDubbed)
    ?? tracks.find((tr) => tr.isDefault && !tr.isAutoDubbed)
    ?? tracks.find((tr) => !tr.isAutoDubbed)
    ?? tracks[0]

  const want = preferredLang.trim().toLowerCase()
  if (!want) return pickOriginal()

  const matches = tracks.filter((tr) => {
    const lc = tr.lang.toLowerCase()
    return lc === want || lc.startsWith(`${want}-`)
  })
  if (!matches.length) return pickOriginal()
  matches.sort((a, b) => {
    if (a.isAutoDubbed !== b.isAutoDubbed) return a.isAutoDubbed ? 1 : -1
    if (want === 'zh') {
      const aHant = /hant|tw|hk/i.test(a.lang)
      const bHant = /hant|tw|hk/i.test(b.lang)
      if (aHant !== bHant) return aHant ? -1 : 1
    }
    if (a.isOriginal !== b.isOriginal) return a.isOriginal ? -1 : 1
    return 0
  })
  return matches[0]
}
