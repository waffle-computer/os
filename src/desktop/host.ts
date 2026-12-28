import '@fontsource-variable/geist/index.css'
import type { DesktopPresentation } from '../ui/shell/ui'
import { TITLE_HEIGHT } from './contracts'
import { desktopParts } from './decoration'
import { LiveDesktop } from './live'
import { mountBoot, mountControls } from './mount'
import './host.css'

export const desktopPresentation: DesktopPresentation = {
  titleBarHeightPx: TITLE_HEIGHT,
  parts: desktopParts,
  mount: (ctx) => new LiveDesktop(ctx, mountControls, mountBoot),
}
