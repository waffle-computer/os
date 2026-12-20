import type { MirroredTerminalOffer, Session } from '../../../src/session/session'
import { ShellReadiness } from '../../../src/session/shell-startup'
import { Phase } from '../../../src/session/state'

type Port = NonNullable<ReturnType<MirroredTerminalOffer['open']>>
type Line = { readonly title: string; readonly text: string; type(bytes: Uint8Array): void }
type Screen = (lines: readonly Line[]) => void

/** A headless page with replaceable presentation and a persistent decoder per offer. */
export class MirrorConsumer {
  private readonly clients = new Map<MirroredTerminalOffer, { port: Port; text: string }>()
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
      const decoder = new TextDecoder()
      this.opens++
      const port = offer.open({ cols: 80, rows: 24 }, (bytes) => {
        const client = this.clients.get(offer)
        if (!client) return
        client.text += decoder.decode(bytes, { stream: true })
        this.paint()
      })
      if (port) this.clients.set(offer, { port, text: '' })
    }
    this.paint()
  }

  private paint(): void {
    const screen = this.screen
    if (!screen) return
    screen(
      Array.from(this.clients, ([offer, { port, text }]) => ({
        title: offer.title,
        text,
        type: (bytes) => {
          if (this.screen !== screen || this.session.state.phase !== Phase.Following) return
          if (!this.session.mirrors?.extras.includes(offer)) return
          if (port.io.readiness === ShellReadiness.Ready) void port.io.send(bytes)
        },
      })),
    )
  }
}
