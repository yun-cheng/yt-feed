/**
 * The Mac app around the page, when there is one (desktop/preload.js): its
 * version, its updates, and whether this tab is on screen yet. Absent in a
 * browser.
 */

export type UpdateState =
  | { phase: 'idle' | 'checking' }
  | { phase: 'downloading' | 'ready' | 'available'; name: string; version: string }
  | { phase: 'error'; error: string }

export interface DesktopApp {
  info(): Promise<{ version: string; updates: UpdateState | null }>
  checkForUpdates(): Promise<UpdateState | null>
  restartToUpdate(): Promise<void>
  openDownloadPage(): Promise<void>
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
