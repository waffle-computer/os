import type { DesktopBoot, Session } from '../../../src/session/session'
import { openWaylandRuntime } from '../../../src/session/wayland'
import { firstDisplay } from './terminal-display'

export const desktopBoot: DesktopBoot = {
  firstWindowTitle: 'Terminal 1',
  openWayland: openWaylandRuntime,
}

/** Headless Desktop boots reserve one display per boot, as the UI does. */
export function useDesktop(session: Session, desktop = desktopBoot) {
  session.desktop = desktop
  session.prepareFirstShell = async () => firstDisplay().display
}
