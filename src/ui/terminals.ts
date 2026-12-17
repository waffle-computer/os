import type { ManagedTerminalPort, Session } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { Phase } from '../session/state'
import { describe } from '../session/storage'
import { openTerminal, type View } from '../terminal/terminal'
import { FirstShell } from './first-shell'
import type { HeldInput, InputSink } from './held-input'
import type { PageKeys } from './page-keys'
import type { ShellWm } from './shell/wm'

const TERMINAL_ID_PREFIX = 'terminal-'
const TERMINAL_TITLE_PREFIX = 'Terminal '
const MOUNT_CLASS = 'wos-terminal-mount'

/** Shared with the view's callbacks while the window opens and after. */
interface Lifecycle {
  /** Set once the window is gone, so late callbacks write nothing. */
  disposed: boolean
  port: ManagedTerminalPort | undefined
}

interface TerminalWindow {
  readonly id: string
  readonly view: View
  readonly mount: HTMLElement
  readonly port: ManagedTerminalPort
  readonly lifecycle: Lifecycle
}

export interface ConsoleOptions {
  readonly session: () => Session | undefined
  /** What is typed into the console while the boot's first shell has no terminal yet. */
  readonly held: HeldInput
  readonly controlChanged: (armed: boolean) => void
}

export interface TerminalsOptions extends ConsoleOptions {
  readonly wm: ShellWm
  /** Keys pressed while a terminal opens and nothing else has the keyboard. */
  readonly pageKeys: PageKeys
  /** Whether the live boot has a shell to type into changed; a boot starts at `Starting`. */
  readonly shellChanged: (readiness: ShellReadiness) => void
  /** Reports an error on the console. */
  readonly report: (message: string) => void
}

function isLive(session: Session, bootId: number | undefined): boolean {
  const { state } = session
  return state.phase === Phase.Ready && !state.closing && state.bootId === bootId
}

/** Opens the `/dev/console` view in `mount` before any session exists. */
export async function openConsole(mount: HTMLElement, options: ConsoleOptions): Promise<View> {
  const { held } = options
  const live = () => options.session()
  const attached = () => live()?.state.phase === Phase.Ready && Boolean(live()?.attached)
  const console = await openTerminal(mount, {
    resize: (cols, rows) => live()?.resize(cols, rows),
    attached: () => held.holding || attached(),
    writeInput: (bytes) => {
      if (held.holding) return held.push(bytes)
      return live()?.writeInput(bytes) ?? Promise.resolve()
    },
    writeReply: (bytes) => live()?.writeReply(bytes) ?? Promise.resolve(),
    controlChanged: (armed) => options.controlChanged(armed),
    report: (error) => console.notice(describe(error)),
  })
  keepFocusOnPadding(mount, console)
  return console
}

/**
 * The console is never a window, so its padding gets what a window body gets from the window
 * manager: a compatibility `mousedown` there never blurs the input, and a tap there focuses it.
 */
function keepFocusOnPadding(mount: HTMLElement, view: View): void {
  mount.addEventListener('mousedown', (event) => {
    if (event.target === mount) event.preventDefault()
  })
  mount.addEventListener('click', (event) => {
    if (event.target === mount) view.focus()
  })
}

/**
 * `/dev/console` (one Ghostty view that is never a window) and the terminal windows of the
 * current boot: opening them on a live boot, closing them, and their focus order.
 */
export class Terminals {
  readonly console: View
  readonly #options: TerminalsOptions
  readonly #windows = new Map<string, TerminalWindow>()
  /** Terminal windows, most recently focused first. */
  #recent: readonly string[] = []
  #next = 1
  /** The live boot's; each boot has its own, so a late answer never counts for the next one. */
  #firstShell: FirstShell | undefined

  constructor(console: View, options: TerminalsOptions) {
    this.console = console
    this.#options = options
  }

  has(id: string): boolean {
    return this.#windows.has(id)
  }

  /** Focuses the terminal window `id`; returns false when `id` is not a terminal window. */
  focus(id: string): boolean {
    const term = this.#windows.get(id)
    if (!term) return false
    term.view.focus()
    this.#recent = [id].concat(this.#recent.filter((other) => other !== id))
    return true
  }

  /** The focused terminal window, else the most recently focused one, else the console. */
  visible(focusedId: string | null): View {
    const focused = focusedId === null ? undefined : this.#windows.get(focusedId)
    if (focused) return focused.view
    const recent = this.#recent.find((id) => this.#windows.has(id))
    return (recent === undefined ? undefined : this.#windows.get(recent)?.view) ?? this.console
  }

  /** A new boot: window numbers restart, so every boot opens Terminal 1 first. */
  newBoot(session: Session): void {
    const { bootId } = session.state
    this.#next = 1
    this.#firstShell = new FirstShell((readiness) => {
      if (!isLive(session, bootId)) return
      // With no shell on its way, what was typed for one goes nowhere.
      if (readiness === ShellReadiness.Ended) this.dropInput()
      this.#options.shellChanged(readiness)
    })
  }

  /** The console is the boot's first shell: it takes what was typed before it. */
  useConsole(): void {
    const session = this.#options.session()
    if (!session) return
    void this.#firstShell?.follow(session.console.ready)
    this.#deliver((bytes) => session.writeInput(bytes))
  }

  /** Typing on the console is held for the boot's first shell. */
  get holdingInput(): boolean {
    return this.#options.held.holding
  }

  /** The boot's first shell is on its way. */
  holdInput(): void {
    this.#options.held.hold()
  }

  /** No shell is on its way any more. */
  dropInput(): void {
    this.#options.held.drop()
  }

  #deliver(sink: InputSink): void {
    void this.#options.held.deliver(sink).catch((error) => this.#options.report(describe(error)))
  }

  /**
   * Opens a terminal window on the live boot and focuses it; `null` when it could not open. With
   * no window focused, keys pressed meanwhile are for it.
   */
  async open(): Promise<string | null> {
    const { pageKeys, wm } = this.#options
    const session = this.#options.session()
    if (!session || !isLive(session, session.state.bootId)) return null
    if (wm.engine.focusedId === null) pageKeys.record()
    const opening = this.#open(session)
    const ready = opening.then((term) => term?.port.io.ready ?? ShellReadiness.Ended)
    void this.#firstShell?.follow(ready)
    const term = await opening
    if (!term) {
      pageKeys.drop()
      return null
    }
    pageKeys.replay()
    return term.id
  }

  async #open(session: Session): Promise<TerminalWindow | null> {
    const { bootId } = session.state
    const number = this.#next++
    const id = `${TERMINAL_ID_PREFIX}${number}`
    const mount = document.createElement('div')
    mount.className = MOUNT_CLASS
    mount.dataset.terminalId = id
    const lifecycle: Lifecycle = { disposed: false, port: undefined }
    let view: View
    try {
      view = await openTerminal(mount, {
        resize: (cols, rows) => lifecycle.port?.io.resize(cols, rows),
        attached: () => isLive(session, bootId) && Boolean(lifecycle.port?.io.attached),
        writeInput: (bytes) => lifecycle.port?.io.send(bytes) ?? Promise.resolve(),
        writeReply: (bytes) => lifecycle.port?.io.reply(bytes) ?? Promise.resolve(),
        controlChanged: (armed) => this.#options.controlChanged(armed),
        report: (error) => {
          if (!lifecycle.disposed) view.notice(describe(error))
        },
      })
    } catch (error) {
      mount.remove()
      this.#options.report(describe(error))
      return null
    }
    const discard = () => {
      lifecycle.disposed = true
      view.dispose()
      mount.remove()
    }
    if (!isLive(session, bootId)) {
      discard()
      return null
    }
    const { columns, rows } = view.geometry()
    const callbacks = {
      output: view.write,
      onExited: () => this.exited(id),
      onFailed: (message: string) => {
        if (!lifecycle.disposed) view.notice(message)
      },
    }
    const port = await session
      .openExtraTerminal({ cols: columns, rows }, callbacks)
      .catch((error: unknown) => {
        this.#options.report(describe(error))
        return null
      })
    if (!port) {
      discard()
      return null
    }
    if (!isLive(session, bootId)) {
      port.io.output = undefined
      await port.close()
      discard()
      return null
    }
    lifecycle.port = port
    const term: TerminalWindow = { id, view, mount, port, lifecycle }
    this.#windows.set(id, term)
    this.#options.wm.addTerminal({ id, title: `${TERMINAL_TITLE_PREFIX}${number}`, mount })
    // The window has taken focus from the console, which commits a word still being composed there.
    this.#deliver((bytes) => port.io.send(bytes))
    return term
  }

  /** The user closed the window: hang up its terminal, then remove it. */
  async close(id: string): Promise<void> {
    const term = this.#windows.get(id)
    if (!term) return
    this.#retire(term)
    await term.port.close()
    this.#dispose(term)
  }

  /** The shell in the window exited: only that window closes. */
  exited(id: string): void {
    const term = this.#windows.get(id)
    if (!term) return
    this.#retire(term)
    this.#dispose(term)
  }

  /** The session is stopping: every terminal window goes with it. */
  disposeWindows(): void {
    for (const term of Array.from(this.#windows.values())) {
      this.#retire(term)
      this.#dispose(term)
    }
  }

  #retire(term: TerminalWindow): void {
    term.lifecycle.disposed = true
    term.port.io.output = undefined
    this.#windows.delete(term.id)
    this.#recent = this.#recent.filter((other) => other !== term.id)
    this.#options.wm.removeWindow(term.id)
  }

  #dispose(term: TerminalWindow): void {
    term.view.dispose()
    term.mount.remove()
  }
}
