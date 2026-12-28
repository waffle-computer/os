import type { DesktopBoot } from '../../../src/session/session'
import { openWaylandRuntime } from '../../../src/session/wayland'

export const desktopBoot: DesktopBoot = {
  firstWindowTitle: 'Terminal 1',
  openWayland: openWaylandRuntime,
}
