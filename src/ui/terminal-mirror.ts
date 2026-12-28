import type { MirroredTerminalOffer } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import type { TerminalGeometry } from '../session/terminal-io'
import type { View } from '../terminal/terminal'

export function geometryOf(view: View): TerminalGeometry {
  const { columns, rows } = view.geometry()
  return { cols: columns, rows }
}

/** One output reader per offer. Only its first completed display write admits input. */
export function bindMirror(
  offer: MirroredTerminalOffer,
  view: View,
  enabled: boolean,
  replayed: (ready: boolean) => void,
) {
  // A late composition commit can land in a replacement field without a new start.
  view.setInputEnabled(false)
  if (enabled) view.setInputEnabled(true)
  const port = offer.open(geometryOf(view), view.write)
  if (port) void port.io.ready.then(() => replayed(port.io.readiness === ShellReadiness.Ready))
  return port
}
