import { Fragment, useEffect, useState } from 'react'
import { apiFetch } from '../lib/api'
import { setPageDefaultOverrides } from '../lib/pageDefaults'
import { setCaptionDefaults } from '../lib/captionDefaults'
import { setCaptionMemory } from '../lib/channelCaptions'
import { setAudioLangDefault, setAudioMemory } from '../lib/audioLang'
import { setSpeedDefaults } from '../lib/playbackSpeeds'
import { setShortcutOverrides } from '../lib/shortcuts'
import { setSpeedKeys } from '../lib/speedKeys'
import { setVideoPanelDefault } from '../lib/videoPanel'
import { setThemeSetting } from '../lib/theme'
import { getLang, onLangChange, setLangSetting, setTranslateSetting, t } from '../lib/i18n'

/**
 * Holds the app back until your settings are in.
 *
 * The app reads the URL into state on its very first render, and "what does
 * this page open on" is half of that reading — a param equal to the default is
 * left out of the URL, so the default decides what an ordinary link means.
 * Rendering first and correcting after would open the feed on the built-in
 * window and then jump to yours. The language is the same: painting in one and
 * switching to another is a flash of the wrong app. A settings read that fails
 * isn't fatal: the built-in defaults are a working app.
 *
 * A change of language remounts everything below (the `key`), which is how
 * every string — in components and plain helpers alike — picks it up. The URL
 * carries where you were, so you land back on the same page.
 */
export default function DefaultsLoader({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false)
  const [lang, setLang] = useState(getLang())

  useEffect(() => onLangChange(() => setLang(getLang())), [])

  useEffect(() => {
    let live = true
    apiFetch('/api/settings', { quiet: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return
        setPageDefaultOverrides(d.values?.page_defaults)
        setCaptionDefaults(d.values)
        setCaptionMemory(d.values?.caption_memory)
        setAudioLangDefault(d.values)
        setAudioMemory(d.values?.audio_memory)
        setSpeedDefaults(d.values?.playback_speeds)
        setShortcutOverrides(d.values?.shortcuts)
        setSpeedKeys(d.values?.speed_keys)
        setVideoPanelDefault(d.values?.video_panel_tab)
        setTranslateSetting(d.values?.translate_lang)
        setThemeSetting(d.values?.theme)
        setLangSetting(d.values?.app_language)
      })
      .catch(() => { /* built-in defaults */ })
      .finally(() => { if (live) setReady(true) })
    return () => { live = false }
  }, [])

  if (!ready) {
    return <div className="flex h-dvh items-center justify-center text-sm text-shade-99">{t('Loading…')}</div>
  }
  return <Fragment key={lang}>{children}</Fragment>
}
