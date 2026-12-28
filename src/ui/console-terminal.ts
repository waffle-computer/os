import { earlyFetch } from '../early/downloads'
import { describe } from '../session/state'
import type { TerminalStyles } from '../terminal/appearance'
import type { TerminalPort } from '../terminal/input'
import { openTerminal, type View } from '../terminal/terminal'

const TEXT_RENDERER = 'canvas2d-fill-text'

interface ConsolePort extends Omit<TerminalPort, 'report'> {
  readonly signal: AbortSignal
  readonly styles: TerminalStyles
  inputEnabled(): boolean
  resize(cols: number, rows: number): void
  report(message: string): void
}

/** Every Console view uses the text renderer, including a followed page's extra terminals. */
export async function openConsole(mount: HTMLElement, port: ConsolePort): Promise<View> {
  port.signal.throwIfAborted()
  const listeners = new AbortController()
  const { signal } = listeners
  let view: View | undefined
  try {
    // Padding presses must not blur the early field while Ghostty opens.
    mount.addEventListener(
      'mousedown',
      (event) => {
        if (event.target === mount && (view?.inputEnabled() ?? port.inputEnabled()))
          event.preventDefault()
      },
      { signal },
    )
    const terminal = await openTerminal(mount, {
      ...port,
      rendererMode: TEXT_RENDERER,
      request: earlyFetch,
      report: (error) => {
        if (!signal.aborted) port.report(describe(error))
      },
    })
    view = terminal
    port.signal.throwIfAborted()
    mount.addEventListener(
      'click',
      (event) => {
        if (event.target === mount && terminal.inputEnabled()) terminal.focus()
      },
      { signal },
    )
    return {
      ...terminal,
      dispose() {
        if (signal.aborted) return
        listeners.abort()
        view = undefined
        terminal.dispose()
      },
    }
  } catch (error) {
    listeners.abort()
    view?.dispose()
    throw error
  }
}
