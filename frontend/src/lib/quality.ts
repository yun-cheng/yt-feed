/**
 * YouTube's playback-quality names, as resolutions people recognise.
 *
 * The embed reports quality as a label of its own ("hd1080", "large"), not a
 * height, and the older ones say nothing useful — "large" is 480p. This is the
 * translation, plus persistence for the user's preferred Auto minimum floor.
 *
 * When running inside the Mac app or with the Chrome extension, `embed-quality.js`
 * runs in the embed's MAIN world and calls `#movie_player.setPlaybackQualityRange`
 * directly over a postMessage bridge (see hooks/videoQuality.ts). Without it,
 * the bar falls back to showing the current quality read-only.
 */

import { savePref } from './prefs'

const LABELS: Record<string, string> = {
  tiny: '144p',
  small: '240p',
  medium: '360p',
  large: '480p',
  hd720: '720p',
  hd1080: '1080p',
  hd1440: '1440p',
  hd2160: '2160p',
  // Predates the hd* names and means "above 1080p" without saying how far, so
  // it's shown as-is rather than guessed at.
  highres: 'HD',
}

export type QualityTier = 'highres' | 'hd2160' | 'hd1440' | 'hd1080' | 'hd720' | 'large' | 'medium' | 'small' | 'tiny'
export type MinQualityPref = 'auto' | 'hd720' | 'hd1080' | 'hd1440'

export const MIN_QUALITY_OPTIONS: readonly MinQualityPref[] = ['auto', 'hd720', 'hd1080', 'hd1440']

const MIN_QUALITY_KEY = 'yt_feed_min_quality'
const MIN_QUALITY_SET = new Set<string>(MIN_QUALITY_OPTIONS)

/**
 * A resolution for one of YouTube's quality names, or null if there's nothing
 * worth showing.
 *
 * Null covers three cases that all mean the same thing to a viewer: the player
 * hasn't decided yet ("unknown", which is what it reports until playback
 * starts), it's on automatic and hasn't settled ("auto"), or it's a name we
 * don't know. A label that says "auto" tells you nothing about what you're
 * actually watching.
 */
export function qualityLabel(quality: string | null | undefined): string | null {
  if (!quality) return null
  return LABELS[quality] ?? null
}

/** Short quality badge for menu items ("4K", "2K", "HD"), or null for SD. */
export function qualityBadge(quality: string | null | undefined): string | null {
  if (quality === 'hd2160' || quality === 'highres') return '4K'
  if (quality === 'hd1440') return '2K'
  if (quality === 'hd1080' || quality === 'hd720') return 'HD'
  return null
}

/** The same, for a file we play ourselves — where the height is simply known. */
export function heightLabel(height: number | null | undefined): string | null {
  return height && height > 0 ? `${height}p` : null
}

/** Read the persisted minimum-quality floor for Auto mode ('auto' = no floor). */
export function getMinQualityPref(): MinQualityPref {
  try {
    const raw = localStorage.getItem(MIN_QUALITY_KEY)
    if (raw && MIN_QUALITY_SET.has(raw)) return raw as MinQualityPref
  } catch { /* private mode / SSR */ }
  return 'auto'
}

/** Persist the minimum-quality floor for Auto mode across videos and sessions. */
export function setMinQualityPref(min: MinQualityPref): void {
  savePref(MIN_QUALITY_KEY, min)
}
