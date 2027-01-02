import type { TerminalFrame } from '@waffle-os/runtime/workspaces'
import { INITIAL_GRID } from '../../../src/session/terminal-display'
import type { MirroredTerminalOffer, Session } from '../../../src/session/session'
import { ShellReadiness } from '../../../src/session/shell-startup'
import { Phase } from '../../../src/session/state'

type Port = NonNullable<ReturnType<MirroredTerminalOffer['open']>>
export interface Line {
  readonly title: string
  readonly text: string
  readonly ready: boolean
  type(bytes: Uint8Array): void
}

class TextDisplay {
  private decoder = new TextDecoder()
  text = ''
  grant?: AbortSignal

  constructor(private readonly paint: () => void) {}

  readonly frame = ({ isCut, state, bytes }: TerminalFrame, signal: AbortSignal) => {
    if (isCut || state) {
      this.grant = signal
      this.decoder = new TextDecoder()
      this.text = state ? this.decoder.decode(state, { stream: true }) : ''
    }
    this.text += this.decoder.decode(bytes, { stream: true })
    this.paint()
  }
}

type Screen = (lines: readonly Line[]) => void

/** A headless page with replaceable presentation and one decoder per parser lifetime. */
export class MirrorConsumer {
  private readonly clients = new Map<MirroredTerminalOffer, { port: Port; display: TextDisplay }>()
  private screen?: Screen
  opens = 0

  constructor(private readonly session: Pick<Session, 'state' | 'mirrors' | 'onChange'>) {
    session.onChange = () => this.sync()
    this.sync()
  }

  mount(screen?: Screen): void {
    this.screen = screen
    this.paint()
  }

  private sync(): void {
    const offers = this.session.mirrors?.extras ?? []
    for (const offer of this.clients.keys()) {
      if (!offers.includes(offer)) this.clients.delete(offer)
    }
    for (const offer of offers) {
      if (this.clients.has(offer)) continue
      const display = new TextDisplay(this.paint)
      this.opens++
      const port = offer.open(INITIAL_GRID, display, this.paint)
      if (port) this.clients.set(offer, { port, display })
    }
    this.paint()
  }

  private line(
    screen: Screen,
    offer: MirroredTerminalOffer,
    port: Port,
    display: TextDisplay,
  ): Line {
    const { text, grant } = display
    const ready = port.io.readiness === ShellReadiness.Ready
    return {
      title: offer.title,
      text,
      ready,
      type: (bytes) => {
        if (!ready || !grant || grant.aborted || this.screen !== screen) return
        if (
          this.session.state.phase !== Phase.Following ||
          !this.session.mirrors?.extras.includes(offer)
        )
          return
        if (port.io.readiness === ShellReadiness.Ready) void port.io.send(bytes)
      },
    }
  }

  private readonly paint = () => {
    const screen = this.screen
    if (!screen) return
    screen(
      Array.from(this.clients, ([offer, { port, display }]) =>
        this.line(screen, offer, port, display),
      ),
    )
  }
}
