import type { MirroredTerminalOffer } from '../session/session'
import type { View } from '../terminal/terminal'

/** The port reports every restart and every acknowledged catch-up, including empty frames. */
export function bindMirror(
  offer: MirroredTerminalOffer,
  view: View,
  enabled: boolean,
  changed: () => void,
) {
  // A late composition commit can land in a replacement field without a new start.
  view.setInputEnabled(false)
  if (enabled) view.setInputEnabled(true)
  return offer.open(view.proposal(), view, changed)
}
