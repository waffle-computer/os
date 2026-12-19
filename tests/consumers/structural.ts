import '../../src/ui/shell.css'
import type { ShellHost, ShellSlots, ShellParts } from '../../src/ui'
import { modes } from './modes'

export function present(
  host: ShellHost,
  slots: ShellSlots,
  parts: ShellParts,
  signal: AbortSignal,
) {
  host.attach(slots, { ...parts, ...modes }, signal)
}
