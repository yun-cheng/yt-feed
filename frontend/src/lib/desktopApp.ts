/**
 * The Mac app around the page, when there is one (desktop/preload.js): its
 * version and its updates. Absent in a browser.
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
}

export function desktopApp(): DesktopApp | null {
  return (window as unknown as { ytfeedApp?: DesktopApp }).ytfeedApp ?? null
}
