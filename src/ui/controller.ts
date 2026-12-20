import type { ClipboardExportResult } from '../compositor/host'
import type { LayoutModeValue, ShellModeValue } from '../wm'

/** What the running shell looks like, for browser tests. */
export interface ShellSnapshot {
  readonly shell: ShellModeValue
  readonly layout: LayoutModeValue
  readonly focusedId: string | null
  readonly windowIds: readonly string[]
  /** `/dev/console` is what the user sees (full stage, the open panel, or kiosk console). */
  readonly consoleInFront: boolean
  /** Desktop mode's console panel is open. */
  readonly consoleOpen: boolean
  /** The phone overview of app cards is open. */
  readonly overviewOpen: boolean
  readonly cursorCss: string | null
  readonly cursorHotspot: { readonly x: number; readonly y: number } | null
  readonly imeEnabled: boolean
  readonly popupCount: number
  readonly waylandSurfaces: number
  readonly gpuBindings: number
}

/** The running shell's test surface; the desktop chunk re-exports the functions below. */
export interface ShellController {
  visibleLines(): readonly string[]
  setLayout(mode: LayoutModeValue): void
  openTerminal(): Promise<string | null>
  moveWaylandWindow(windowId: string, outputId: string): Promise<boolean>
  exportClipboard(write?: (text: string) => Promise<void>): Promise<ClipboardExportResult>
  importClipboard(text: string | null): void
  snapshot(): ShellSnapshot
}

const UNAVAILABLE: ClipboardExportResult = { ok: false, error: 'Desktop unavailable' }

let active: ShellController | undefined

export function setController(controller: ShellController | undefined): void {
  active = controller
}

export const visibleLines = (): readonly string[] => active?.visibleLines() ?? []
export const setLayoutMode = (mode: LayoutModeValue): void => active?.setLayout(mode)
export const openNewTerminal = (): Promise<string | null> =>
  active?.openTerminal() ?? Promise.resolve(null)
export const moveWaylandWindow = (windowId: string, outputId: string): Promise<boolean> =>
  active?.moveWaylandWindow(windowId, outputId) ?? Promise.resolve(false)
export const exportClipboard = (
  write?: (text: string) => Promise<void>,
): Promise<ClipboardExportResult> => active?.exportClipboard(write) ?? Promise.resolve(UNAVAILABLE)
export const importClipboard = (text: string | null): void => active?.importClipboard(text)
export const desktopSnapshot = (): ShellSnapshot | undefined => active?.snapshot()
