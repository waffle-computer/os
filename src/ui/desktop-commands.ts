import { PAUSED, UNAVAILABLE } from '../commands/automation'
import { Application, Source, refused, type Caller } from '../commands/contract'
import { DesktopCommands } from '../commands/desktop'
import { Open } from '../commands/open'
import { pending } from '../commands/pending'
import { openTerminal } from '../commands/terminal'
import type {
  GuestCommand,
  GuestDispatch,
  TerminalOrigin,
} from '../session/commands/desktop-command'
import type { Session } from '../session/session'
import { MAIN_OUTPUT } from '../wm'
import { showAutomation } from './automation'
import type { ShellWm } from './shell/wm'
import type { StageContext } from './stage'
import type { Terminals } from './terminals'

/** Keep guest access tied to both the boot and the original presentation. */
export class BootCommands {
  readonly #lifetime = new AbortController()
  readonly commands: DesktopCommands
  readonly #session?: Session

  constructor(
    private readonly page: StageContext,
    private readonly wm: ShellWm,
    private readonly terminals: Terminals,
    private readonly local: () => Session | undefined,
    stock: boolean,
  ) {
    const { signal } = this.#lifetime
    this.commands = new DesktopCommands(wm, signal, (id) => terminals.title(id))
    this.#session = local()
    if (this.#session) this.#session.desktopCommands = this.#guest
    const binding = page.binding()
    if (binding) this.present(binding.signal)
    if (stock) this.#stockTerminal(signal)
  }

  present(binding: AbortSignal) {
    if (!this.#session) return
    const signal = AbortSignal.any([binding, this.#lifetime.signal])
    showAutomation(this.page.roots.main, this.commands.automation, signal)
  }

  dispose() {
    if (this.#session?.desktopCommands === this.#guest) this.#session.desktopCommands = undefined
    this.#lifetime.abort()
  }

  newTerminal(output = MAIN_OUTPUT): Promise<string | null> {
    if (!this.local()?.canRequestTerminal) return Promise.resolve(null)
    // The host may open a terminal between presentations. Only guest calls require a live view.
    const dispatch = this.commands.user(this.#lifetime.signal, output)
    const result = dispatch(Open, { app: Application.Terminal, additional: true, output })
    return Promise.resolve(result).then((opened) => {
      if (!opened.ok) return null
      const { engine } = this.wm
      return engine.windowIds.find((id) => this.commands.windowId(id) === opened.target) ?? null
    })
  }

  #stockTerminal(signal: AbortSignal) {
    const host = {
      canOpenTerminal: () => Boolean(this.local()?.canRequestTerminal),
      newTerminal: (output: string, pending: AbortSignal) => this.terminals.open(output, pending),
    }
    this.commands.applications(
      () => [Application.Terminal],
      (input, context) => {
        if (input.app?.toLowerCase() !== Application.Terminal.toLowerCase())
          return refused('Only Terminal is available on this desktop.')
        return openTerminal(host, () => this.wm.engine.frame.get(), input, context)
      },
      signal,
    )
  }

  #available() {
    return Boolean(
      this.#session &&
      this.#session === this.local() &&
      this.page.enabled() &&
      !this.page.bar.visible &&
      !this.wm.engine.layers.some((layer) => layer.holdsFocus),
    )
  }

  #caller(request: GuestCommand, signal: AbortSignal, origin?: TerminalOrigin): Caller {
    const terminal = origin && this.terminals.origin(origin.io)
    const key = terminal && this.wm.views.mountKey(terminal)
    return {
      source: Source.Guest,
      terminal,
      output: terminal ? this.wm.engine.get(terminal)?.output : MAIN_OUTPUT,
      cwd: request.cwd,
      signal,
      current: () =>
        this.#available() &&
        !signal.aborted &&
        (!origin || origin.current()) &&
        (!terminal || (key !== undefined && this.wm.views.mountKey(terminal) === key)),
    }
  }

  readonly #guest: GuestDispatch = async (request, writer) => {
    const { automation, catalogue } = this.commands
    const binding = this.page.binding()
    const stopped = automation.signal.aborted
    const admitted = !stopped && binding && this.#available()
    const signal = AbortSignal.any([
      this.#lifetime.signal,
      automation.signal,
      request.signal,
      binding?.signal ?? AbortSignal.abort(),
    ])
    const cli = import('../commands/cli')
    if (!admitted) {
      const reason = stopped ? PAUSED : UNAVAILABLE
      return (await cli).runCli(request.cmd, request.argv, writer, [], reason)
    }
    await automation.track(async () => {
      automation.announce(this.#caller(request, signal), 'Desktop command')
      const [adapter, origin] = await Promise.all([cli, pending(request.origin(), signal)])
      if (request.signal.aborted) return
      const caller = this.#caller(request, signal, origin)
      const refusal = caller.current() ? undefined : UNAVAILABLE
      await adapter.runCli(
        request.cmd,
        request.argv,
        writer,
        catalogue.declarations(caller),
        refusal,
      )
    })
  }
}
