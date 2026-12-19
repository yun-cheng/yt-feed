/**
 * Which tab the panel over the video opens on — the `video_panel_tab` setting.
 * Installed at startup by DefaultsLoader and again when Settings saves, the
 * same way the caption defaults are; the watch page reads it for each video.
 */
export type VideoPanelTab = 'info' | 'comments' | 'transcript' | 'ask'

/** Every top-level tab the panel can show. Info holds Info and Comments under
 *  subtabs (the `video_panel_tab` setting still picks which of the two opens
 *  first), Bookmarks holds the video's chapters, saved moments, and repeat
 *  passages under subtabs, and Notes is what you write about it. Chat is a
 *  finished stream's chat replay, there only on a stream that had one. */
export type PanelTabKey = Exclude<VideoPanelTab, 'comments'> | 'bookmarks' | 'notes' | 'chat'

const TABS: readonly VideoPanelTab[] = ['info', 'comments', 'transcript', 'ask']
const FALLBACK: VideoPanelTab = 'comments'

let current: VideoPanelTab = FALLBACK

/** Anything the frontend doesn't know as a tab reads as the built-in default. */
export function setVideoPanelDefault(value: unknown) {
  current = TABS.includes(value as VideoPanelTab) ? (value as VideoPanelTab) : FALLBACK
}

export function videoPanelDefault(): VideoPanelTab { return current }
