import '../../src/ui/shell.css'
import type { ShellHost, ShellSlots, DesktopParts } from '../../src/ui'
import { modes } from './modes'

export function present(
  host: ShellHost<DesktopParts>,
  slots: ShellSlots,
  parts: DesktopParts,
  signal: AbortSignal,
) {
  host.attach(slots, { ...parts, ...modes }, signal)
}
