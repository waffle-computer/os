import { readline, type ReadlineApi } from '@ghostty-webgpu/line-editor'
import { App, type ClientProps } from '../src/desktop/contracts'
import { stroke } from '../src/terminal/keys'
import type { TerminalStyles } from '../src/terminal/appearance'
import { prepareTerminal, type PreparedTerminal } from '../src/terminal/terminal'
import { Demo, type Mark, output, prompt } from './terminal-output'

type Terminal = PreparedTerminal['terminal']
const Decision = { Pass: 'pass', Claim: 'claim' } as const
const Control = { Clear: 'KeyL', Previous: 'KeyP', Next: 'KeyN' } as const
const Key = { Up: 'ArrowUp', Down: 'ArrowDown' } as const
const Result = { End: 'end', Submit: 'submit' } as const

function shortcuts(terminal: Terminal, clear: () => void) {
  terminal.connectInput((input) => {
    if (!('event' in input)) return Decision.Pass
    const { event } = input
    if (
      event.type !== 'keydown' ||
      !event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey
    )
      return Decision.Pass
    if (event.code === Control.Clear) clear()
    if (event.code !== Control.Previous && event.code !== Control.Next) return Decision.Pass
    terminal.key(stroke(event.code === Control.Previous ? Key.Up : Key.Down))
    return Decision.Claim
  })
}

async function read(editor: ReadlineApi, props: ClientProps, execute: (line: string) => void) {
  for (;;) {
    const result = await editor.read({ prompt })
    if (result.kind === Result.End) return props.close()
    if (result.kind !== Result.Submit) continue
    const line = result.text.trim()
    if (line === Demo.Quit) return props.close()
    execute(line)
  }
}

function desktopActions(props: ClientProps) {
  const actions = new Map<string, () => void>([
    [Demo.Commands, props.commands],
    [Demo.Lock, props.lock],
  ])
  for (const name of Object.values(App)) actions.set(name.toLowerCase(), () => props.open(name))
  return actions
}

/** Save the examples for reflow. Reprinting a line must never run its action again. */
function presentExamples(
  terminal: Terminal,
  props: ClientProps,
  mark: Mark,
  report: (error: unknown) => void,
) {
  const { api: editor } = terminal.use(readline({ onError: report }))
  const actions = desktopActions(props)
  const commands: string[] = [Demo.Information, Demo.List]
  let columns = terminal.geometry().columns
  function clear() {
    commands.length = 0
    terminal.clear()
  }
  function record(line: string) {
    const command = prompt + line
    if (!line || actions.has(line)) return command
    return command + '\n' + output(line, props, mark, columns)
  }
  function refresh() {
    if (!commands.length) return
    terminal.clear()
    editor.print(commands.map(record).join('\n'))
  }
  function execute(line: string) {
    if (line === Demo.Clear) return clear()
    commands.push(line)
    const action = actions.get(line)
    if (action) return action()
    if (line) editor.print(output(line, props, mark, columns))
  }

  shortcuts(terminal, clear)
  terminal.onResize(({ cols }) => {
    if (columns === cols) return
    columns = cols
    refresh()
  })
  refresh()
  void read(editor, props, execute).catch(report)
  return refresh
}

// Ghostty multiplies the measured font box. JetBrains Mono at 15 px measures 20 px high.
// A 9 × 18 cell keeps each half-block in the Waffle mark square.
const LINE_HEIGHT = 0.92

export function mountTerminal(
  mount: HTMLElement,
  styles: TerminalStyles,
  mark: Promise<Mark>,
  props: ClientProps,
) {
  let closed = false
  let terminal: Terminal | undefined
  let unbind: (() => void) | undefined
  let refresh: (() => void) | undefined

  function dispose() {
    if (closed) return
    closed = true
    unbind?.()
    terminal?.dispose()
  }
  function report(error: unknown) {
    if (closed) return
    dispose()
    console.error(error)
    mount.textContent = 'The terminal could not start.'
  }
  async function open() {
    const icon = await mark
    if (closed) return
    // Only the page owns the shared emulator download. A window can close while a sibling opens.
    const prepared = await prepareTerminal(mount, styles)
    terminal = prepared.terminal
    if (closed) return terminal.dispose()
    unbind = styles.bind(terminal, prepared.appearance)
    terminal.setFont({ lineHeight: LINE_HEIGHT })
    terminal.setAccessibleLabel('Terminal input')
    terminal.setAccessibilityEnabled(true)
    terminal.textarea!.dataset.terminalInput = ''
    delete mount.dataset.terminalInput
    refresh = presentExamples(terminal, props, icon, report)
    if (mount.ownerDocument.activeElement === mount) terminal.focus()
  }

  void open().catch(report)
  return { dispose, refresh: () => refresh?.() }
}
