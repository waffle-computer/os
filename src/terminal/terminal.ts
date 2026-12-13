import '@fontsource-variable/jetbrains-mono'
import { readline, type ReadResult } from '@ghostty-webgpu/line-editor'
import { Terminal } from 'ghostty-webgpu'
import { connectKeys } from './keys'
import { routeInput, type InputPort } from './input'

const font = {
  family: '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace',
  size: 16,
}
const BULK = 4096
const DENY = 'denied'
function rgb(hex: string) {
  const channel = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16)
  return { r: channel(0), g: channel(2), b: channel(4) }
}
const ansi = [
  '34394a',
  'ff8585',
  '95d99d',
  'ffc53d',
  '88baff',
  'd89af6',
  '79dce3',
  'dcdfea',
  '8991a6',
  'ffa9a2',
  'b2f5bc',
  'ffdc83',
  'a4ccff',
  'edbcff',
  'a8f6fa',
  'ffffff',
].map(rgb)

function theme(terminal: Terminal) {
  const base = terminal.appearance.theme
  const background = rgb('11131a')
  terminal.setTheme({
    ...base,
    background,
    foreground: rgb('dcdfea'),
    cursor: rgb('ffc53d'),
    cursorText: background,
    selectionBackground: rgb('425273'),
    selectionForeground: rgb('ffffff'),
    palette: ansi.concat(base.palette.slice(ansi.length)),
  })
}

interface Callbacks extends InputPort {
  controlChanged(armed: boolean): void
  resize(cols: number, rows: number): void
}

function connect(terminal: Terminal, callbacks: Callbacks) {
  const { columns, rows } = terminal.geometry()
  callbacks.resize(columns, rows)
  const size = terminal.onResize((event) => callbacks.resize(event.cols, event.rows))
  const data = terminal.onData(routeInput(callbacks))
  const createEditor = () => terminal.use(readline({ onError: callbacks.report }))
  let editor = createEditor()
  const keys = connectKeys(terminal, callbacks.controlChanged)
  let pending: Promise<ReadResult> | undefined
  return {
    keys,
    prompt(prompt: string, signal?: AbortSignal) {
      pending = editor.api.read({ prompt, signal })
      return pending
    },
    geometry: () => terminal.geometry(),
    clear: () => terminal.reset(),
    async joinRead() {
      await pending?.catch(() => {})
      editor.dispose()
      editor = createEditor()
      keys.reset()
    },
    notice(text: string) {
      if (editor.api.active) editor.api.print(text)
      else terminal.write(`\r\n${text}\r\n`)
    },
    output(text: string) {
      terminal.write(text)
    },
    async write(bytes: Uint8Array) {
      if (bytes.length >= BULK) await terminal.writeBatched(bytes)
      else terminal.write(bytes)
    },
    focus: () => terminal.focus(),
    visibleLines: () => terminal.visibleLines(),
    dispose() {
      keys.dispose()
      data.dispose()
      size.dispose()
      editor.dispose()
      terminal.clear()
      terminal.dispose()
    },
  }
}

export async function openTerminal(container: HTMLElement, callbacks: Callbacks) {
  const terminal = await Terminal.create({ appearance: { font }, clipboardWrite: () => DENY })
  try {
    terminal.setAccessibleLabel('Waffle OS terminal')
    await terminal.open(container)
    theme(terminal)
    return connect(terminal, callbacks)
  } catch (error) {
    terminal.dispose()
    throw error
  }
}

export type View = Awaited<ReturnType<typeof openTerminal>>
