import type { ManagedTerminalPort, Session } from '../session/session'
import { Phase } from '../session/state'
import { describe } from '../session/storage'
import { openTerminal, type View } from '../terminal/terminal'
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
  readonly controlChanged: (armed: boolean) => void
}

export interface TerminalsOptions extends ConsoleOptions {
  readonly wm: ShellWm
  /** Reports an error on the console. */
  readonly report: (message: string) => void
}

function isLive(session: Session, bootId: number | undefined): boolean {
  const { state } = session
  return (
    state.phase === Phase.Ready && !state.closing && !state.releasing && state.bootId === bootId
  )
}

/** Opens the `/dev/console` view in `mount` before any session exists. */
export async function openConsole(mount: HTMLElement, options: ConsoleOptions): Promise<View> {
  const live = () => options.session()
  const console = await openTerminal(mount, {
    resize: (cols, rows) => live()?.resize(cols, rows),
    attached: () => live()?.state.phase === Phase.Ready && Boolean(live()?.attached),
    writeInput: (bytes) => live()?.writeInput(bytes) ?? Promise.resolve(),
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

  constructor(console: View, options: TerminalsOptions) {
    this.console = console
    this.#options = options
  }

  get count(): number {
    return this.#windows.size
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

  /** Window numbers restart with each boot, so every boot opens Terminal 1 first. */
  resetNumbering(): void {
    this.#next = 1
  }

  /** Opens a terminal window on the live boot and focuses it; `null` when it could not open. */
  async open(): Promise<string | null> {
    const session = this.#options.session()
    if (!session || session.state.phase !== Phase.Ready) return null
    if (session.state.closing || session.state.releasing) return null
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
    const port = await session.openExtraTerminal(
      { cols: columns, rows },
      {
        output: view.write,
        onExited: () => this.exited(id),
        onFailed: (message) => {
          if (!lifecycle.disposed) view.notice(message)
        },
      },
    )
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
    this.#windows.set(id, { id, view, mount, port, lifecycle })
    this.#options.wm.addTerminal({ id, title: `${TERMINAL_TITLE_PREFIX}${number}`, mount })
    return id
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
