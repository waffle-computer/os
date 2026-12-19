import { Terminal } from 'ghostty-webgpu'
import { GhosttyRuntime } from 'ghostty-webgpu/core'
import { TerminalStyles } from './appearance'
import { connectInput, type TerminalPort } from './input'

const BULK = 4096
const DENY = 'denied'

interface Callbacks extends TerminalPort {
  readonly styles?: TerminalStyles
  resize(cols: number, rows: number): void
}

function connect(terminal: Terminal, callbacks: Callbacks, mount: HTMLElement, unbind: () => void) {
  const { columns, rows } = terminal.geometry()
  callbacks.resize(columns, rows)
  const size = terminal.onResize((event) => callbacks.resize(event.cols, event.rows))
  const input = connectInput(terminal, callbacks)
  return {
    ...input,
    mount,
    geometry: () => terminal.geometry(),
    clear: () => {
      input.keys.reset()
      terminal.reset()
    },
    notice(text: string) {
      terminal.write(`\r\n${text}\r\n`)
    },
    async write(bytes: Uint8Array) {
      if (bytes.length >= BULK) await terminal.writeBatched(bytes)
      else terminal.write(bytes)
    },
    visibleLines: () => terminal.visibleLines(),
    dispose() {
      unbind()
      input.dispose()
      size.dispose()
      terminal.clear()
      terminal.dispose()
    },
  }
}

let emulator: Promise<GhosttyRuntime> | undefined

/**
 * The one emulator every terminal runs on, for as long as the page lives. A browser gives a page few
 * WebAssembly memories, and each shell and command needs one.
 */
function sharedEmulator(): Promise<GhosttyRuntime> {
  emulator ??= GhosttyRuntime.create().catch((error: unknown) => {
    emulator = undefined
    throw error
  })
  return emulator
}

export async function openTerminal(container: HTMLElement, callbacks: Callbacks) {
  const styles = callbacks.styles ?? new TerminalStyles()
  // Not awaited first, so that the renderer downloads while the emulator does.
  const terminal = await Terminal.create({
    appearance: { font: styles.font, backgroundOpacity: 0 },
    clipboardWrite: () => DENY,
    runtime: { kind: 'borrowed', runtime: sharedEmulator() },
  })
  let unbind: (() => void) | undefined
  try {
    terminal.setAccessibleLabel('Waffle OS terminal')
    await terminal.open(container)
    unbind = styles.bind(terminal)
    return connect(terminal, callbacks, container, unbind)
  } catch (error) {
    unbind?.()
    terminal.dispose()
    throw error
  }
}

export type View = Awaited<ReturnType<typeof openTerminal>>
