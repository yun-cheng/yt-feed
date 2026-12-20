import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { baseAudioLang, onAudioSettingsChange, resolvedAudioLang, saveChannelAudioLang } from '../lib/audioLang'

const ALLOWED_EMBED_ORIGINS = new Set([
  'https://www.youtube.com',
  'https://www.youtube-nocookie.com',
])

export type AudioTrackInfo = {
  id: string
  lang: string
  name: string
  isDefault: boolean
  isOriginal: boolean
  isAutoDubbed: boolean
}

export type RemoteAudioState = {
  available: boolean
  tracks: AudioTrackInfo[]
  currentId: string | null
  selectTrack: (track: AudioTrackInfo) => void
}

type AudioReply = {
  __ytFeed?: string
  op?: string
  ready?: boolean
  tracks?: unknown
  currentId?: unknown
}

/**
 * Read and switch multi-language audio tracks on an embedded YouTube player
 * via `embed-quality.js` (MAIN world) over postMessage, automatically applying
 * the user's `audio_lang` default or per-channel remembered language.
 */
export function useRemoteAudioTrack(
  hostRef: RefObject<HTMLElement | null>,
  resetKey?: string,
  channelId?: string | null,
  enabled = true,
): RemoteAudioState {
  const [available, setAvailable] = useState(false)
  const [tracks, setTracks] = useState<AudioTrackInfo[]>([])
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [settingsRev, setSettingsRev] = useState(0)
  // Remember if the user explicitly picked a track on this video so a late
  // settings refresh or metadata arrival does not override their manual choice.
  const manualPickRef = useRef(false)

  useEffect(() => onAudioSettingsChange(() => setSettingsRev((n) => n + 1)), [])

  const send = useCallback((msg: Record<string, unknown>) => {
    if (!enabled) return false
    const frame = hostRef.current?.querySelector('iframe')
    if (!frame?.contentWindow) return false
    let origin: string
    try {
      origin = new URL(frame.src).origin
    } catch {
      return false
    }
    if (!ALLOWED_EMBED_ORIGINS.has(origin)) return false
    frame.contentWindow.postMessage({ __ytFeed: 'audio', ...msg }, origin)
    return true
  }, [hostRef, enabled])

  useEffect(() => {
    setAvailable(false)
    setTracks([])
    setCurrentId(null)
    manualPickRef.current = false
  }, [resetKey, enabled])

  useEffect(() => {
    if (!enabled) return
    const onMessage = (e: MessageEvent) => {
      if (!ALLOWED_EMBED_ORIGINS.has(e.origin)) return
      const frameWindow = hostRef.current?.querySelector('iframe')?.contentWindow
      if (!frameWindow || e.source !== frameWindow) return
      const d = e.data as AudioReply | null
      if (!d || d.__ytFeed !== 'audio' || d.op !== 'state') return
      if (d.ready) setAvailable(true)
      if (Array.isArray(d.tracks)) {
        const clean = d.tracks.filter(
          (x): x is AudioTrackInfo => Boolean(x && typeof x === 'object' && typeof (x as AudioTrackInfo).id === 'string' && typeof (x as AudioTrackInfo).name === 'string'),
        )
        setTracks(clean)
      }
      if (typeof d.currentId === 'string') setCurrentId(d.currentId)
      else if (d.currentId === null) setCurrentId(null)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [hostRef, enabled])

  // Handshake: ping until the MAIN-world embed script answers (at most 10 tries).
  useEffect(() => {
    if (!enabled || available) return
    let tries = 1
    send({ op: 'ping' })
    const id = window.setInterval(() => {
      if (++tries > 10) { window.clearInterval(id); return }
      send({ op: 'ping' })
    }, 400)
    return () => window.clearInterval(id)
  }, [enabled, available, resetKey, send])

  // Apply the preferred audio language (per-channel memory or default) once ready.
  useEffect(() => {
    if (!enabled || !available || manualPickRef.current) return
    const lang = resolvedAudioLang(channelId)
    send({ op: 'set', lang })
  }, [enabled, available, channelId, settingsRev, resetKey, send])

  const selectTrack = useCallback((track: AudioTrackInfo) => {
    manualPickRef.current = true
    setCurrentId(track.id)
    send({ op: 'set', trackId: track.id })
    if (channelId) {
      saveChannelAudioLang(channelId, track.isOriginal ? '' : baseAudioLang(track.lang))
    }
  }, [channelId, send])

  return { available, tracks, currentId, selectTrack }
}
