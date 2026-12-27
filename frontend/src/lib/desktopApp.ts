/**
 * The Mac app around the page, when there is one (desktop/preload.js): its
 * version, its updates, and whether this tab is on screen yet. Absent in a
 * browser.
 */

export type UpdateState =
  | { phase: 'idle' | 'checking' }
  | { phase: 'downloading' | 'ready' | 'available' | 'skipped'; name: string; version: string }
  | { phase: 'error'; error: string }

export interface DesktopApp {
  /** `previous`: the version goBack returns to. */
  info(): Promise<{ version: string; updates: UpdateState | null; previous?: string | null }>
  /** `anyway`: the one you went back from, too. */
  checkForUpdates(anyway?: boolean): Promise<UpdateState | null>
  goBack?(): Promise<void>
  restartToUpdate(): Promise<void>
  openDownloadPage(): Promise<void>
  /** The system's folder picker; null when cancelled. */
  chooseFolder?(): Promise<string | null>
  onUpdateState(cb: (s: UpdateState) => void): () => void
  /** Resolves once this page's tab is on screen (see lib/tabShown). Absent in
   *  versions of the app before tabs. */
  whenShown?(): Promise<void>
  /** Toggle instant non-Spaces video fullscreen in the Mac app. */
  setVideoFullscreen?(on: boolean): Promise<boolean>
  onVideoFullscreenExit?(cb: () => void): () => void
}

export function desktopApp(): DesktopApp | null {
  return (window as unknown as { ytfeedApp?: DesktopApp }).ytfeedApp ?? null
}
