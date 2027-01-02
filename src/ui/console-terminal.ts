import { earlyFetch } from '../early/downloads'
import { describe } from '../session/state'
import { INITIAL_GRID } from '../session/terminal-display'
import type { PromptObserver } from '../terminal/prompt'
import type { TerminalStyles } from '../terminal/appearance'
import type { TerminalPort } from '../terminal/input'
import { openTerminal, type View } from '../terminal/terminal'

const TEXT_RENDERER = 'canvas2d-fill-text'

interface ConsolePort extends Omit<TerminalPort, 'report'> {
  readonly prompt?: () => PromptObserver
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
  const signal = AbortSignal.any([listeners.signal, port.signal])
  let view: View | undefined
  // Padding presses must not blur the early field while Ghostty opens.
  const keepFocus = (event: MouseEvent) => {
    if (event.target === mount && (view?.inputEnabled() ?? port.inputEnabled()))
      event.preventDefault()
  }
  mount.addEventListener('mousedown', keepFocus, { signal })
  try {
    const terminal = await openTerminal(mount, {
      ...port,
      initial: INITIAL_GRID,
      rendererMode: TEXT_RENDERER,
      request: earlyFetch,
      report: (error) => {
        if (!signal.aborted) port.report(describe(error))
      },
    })
    view = terminal
    signal.throwIfAborted()
    mount.addEventListener(
      'click',
      (event) => {
        if (event.target === mount && terminal.inputEnabled()) terminal.focus()
      },
      { signal },
    )
    // Extend the view's lifetime without copying its current parser and input getters.
    const dispose = terminal.dispose.bind(terminal)
    terminal.dispose = () => {
      if (listeners.signal.aborted) return
      listeners.abort()
      view = undefined
      dispose()
    }
    return terminal
  } catch (error) {
    listeners.abort()
    view?.dispose()
    throw error
  }
}
