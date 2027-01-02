import type { ClipboardExportResult } from '../compositor/host'
import { openWaylandRuntime } from '../session/wayland'
import { ShellMode } from '../shell-mode'
import { LayerKind, type LayoutModeValue } from '../wm'
import { defaultParts } from './defaults'
import { DesktopStage, type DesktopOptions } from './desktop-stage'
import type { DesktopParts, ShellTarget } from './host'
import { storedCardLook } from './shell/card-look'
import type { DesktopPresentation } from './shell/ui'
import { FIRST_TERMINAL_TITLE } from './terminals'
import './desktop.css'

export type { DesktopOptions, DesktopPresentation }

let active: DesktopStage | undefined

/** A windowed shell. Embedders may supply their own controls and card preferences. */
export function desktopTarget(presentation?: DesktopPresentation, options: DesktopOptions = {}) {
  return {
    mode: ShellMode.Desktop,
    desktop: { firstWindowTitle: FIRST_TERMINAL_TITLE, openWayland: openWaylandRuntime },
    defaults: defaultParts,
    create(context) {
      const { signal } = context
      signal.throwIfAborted()
      const look = context.pageKeys ? storedCardLook(() => localStorage) : undefined
      const stage = new DesktopStage(context, presentation, {
        titleBarHeightPx: presentation?.titleBarHeightPx ?? options.titleBarHeightPx,
        cardLook: options.cardLook ?? look?.read(),
        onCardLookChange: options.onCardLookChange ?? look?.remember.bind(look),
      })
      active = stage
      signal.addEventListener(
        'abort',
        () => {
          if (active === stage) active = undefined
        },
        { once: true },
      )
      return stage
    },
  } satisfies ShellTarget<DesktopParts>
}

/** The browser driver follows the stage across presentation swaps. */
export const setLayoutMode = (mode: LayoutModeValue): void => active?.wm.setLayout(mode)
export const openNewTerminal = (): Promise<string | null> =>
  active?.terminals.open() ?? Promise.resolve(null)
export const moveWaylandWindow = (windowId: string, outputId: string): Promise<boolean> =>
  active?.waylandTransfers.move(windowId, outputId) ?? Promise.resolve(false)
export const importClipboard = (text: string | null): void =>
  active?.compositor?.importHostClipboardText(text)
export function exportClipboard(
  write?: (text: string) => Promise<void>,
): Promise<ClipboardExportResult> {
  if (!active) return Promise.resolve({ ok: false, error: 'Desktop unavailable' })
  if (!active.compositor) return Promise.resolve({ ok: false, error: 'Compositor unavailable' })
  return active.compositor.exportSelectionToHostClipboard(write)
}

export function desktopSnapshot() {
  if (!active) return
  const { wm, compositor } = active
  const connection = compositor?.focusedConnectionGen ?? null
  const cursor = connection === null ? undefined : compositor?.getAppliedCursor(connection)
  const { engine } = wm
  return {
    layout: wm.layout,
    focusedId: engine.focusedId,
    windowIds: engine.windowIds,
    overviewOpen: engine.layers.some((layer) => layer.kind === LayerKind.Overview),
    cursorCss: cursor?.css ?? null,
    cursorHotspot: cursor ? { x: cursor.hotspotX, y: cursor.hotspotY } : null,
    imeEnabled: compositor?.imeActive ?? false,
    popupCount: compositor?.popupCount ?? 0,
    waylandSurfaces: compositor?.surfaceCount ?? 0,
    gpuBindings: compositor?.gpuBindingCount ?? 0,
  }
}
