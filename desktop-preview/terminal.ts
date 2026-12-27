import { readline, type ReadlineApi, type ReadResult } from '@ghostty-webgpu/line-editor'
import { App, type ClientProps } from '../src/desktop/contracts'
import { bindSelectionMenu } from '../src/terminal/input'
import { stroke } from '../src/terminal/keys'
import type { TerminalStyles } from '../src/terminal/appearance'
import { prepareTerminal, type PreparedTerminal } from '../src/terminal/terminal'
import { Demo, type Mark, output, prompt, type SystemInfo } from './terminal-output'

type Terminal = PreparedTerminal['terminal']
type Actions = Pick<ClientProps, 'close' | 'commands' | 'lock' | 'open'>
const Decision = { Pass: 'pass', Claim: 'claim' } as const
const Control = { Clear: 'KeyL', Previous: 'KeyP', Next: 'KeyN' } as const
const Key = { Up: 'ArrowUp', Down: 'ArrowDown' } as const
const Result = { End: 'end', Submit: 'submit' } as const
type Entry = Exclude<ReadResult, { kind: typeof Result.End }>
const secondaryPrompt = '> '

function bindInput(terminal: Terminal, clear: () => void) {
  const { signal } = terminal.connectInput((input) => {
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
  bindSelectionMenu(terminal, signal)
}

async function read(editor: ReadlineApi, props: Actions, append: (entry: Entry) => void) {
  for (;;) {
    const result = await editor.read({ prompt, secondaryPrompt })
    if (result.kind === Result.End) return props.close()
    if (result.kind === Result.Submit && result.text.trim() === Demo.Quit) return props.close()
    append(result)
  }
}

function desktopActions(props: Actions) {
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
  props: Actions,
  mark: Mark,
  info: () => SystemInfo,
  report: (error: unknown) => void,
) {
  const { api: editor } = terminal.use(readline({ onError: report }))
  const actions = desktopActions(props)
  const entries: Entry[] = [Demo.Information, Demo.List].map((text) => ({
    kind: Result.Submit,
    text,
  }))
  let columns = terminal.geometry().columns
  function clear() {
    entries.length = 0
    terminal.clear()
  }
  function record(entry: Entry) {
    if (entry.kind !== Result.Submit) return '^C'
    const line = entry.text.trim()
    const command = prompt + entry.text.replaceAll('\n', '\n' + secondaryPrompt)
    if (!line || actions.has(line)) return command
    return command + '\n' + output(line, info(), mark, columns)
  }
  function refresh() {
    terminal.clear()
    if (!entries.length) {
      // With no output to print, use Readline's clear action to refit the draft alone.
      terminal.key(stroke(Control.Clear, true))
      return
    }
    editor.print(entries.map(record).join('\n'))
  }
  function append(entry: Entry) {
    entries.push(entry)
    if (entry.kind !== Result.Submit) return
    const line = entry.text.trim()
    if (line === Demo.Clear) return clear()
    const action = actions.get(line)
    if (action) return action()
    if (line) editor.print(output(line, info(), mark, columns))
  }

  bindInput(terminal, clear)
  terminal.onResize(({ cols }) => {
    if (columns === cols) return
    columns = cols
    refresh()
  })
  refresh()
  void read(editor, props, append).catch(report)
  return refresh
}

// Ghostty multiplies the measured font box. JetBrains Mono at 15 px measures 20 px high.
// A 9 × 18 cell keeps each half-block in the Waffle mark square.
const LINE_HEIGHT = 0.92

export function mountTerminal(
  mount: HTMLElement,
  styles: TerminalStyles,
  mark: Promise<Mark>,
  props: Actions,
  info: SystemInfo,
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
    refresh = presentExamples(terminal, props, icon, () => info, report)
    if (mount.ownerDocument.activeElement === mount) terminal.focus()
    // A menu opened during startup can still hold the temporary focus target.
    mount.removeAttribute('tabindex')
  }

  void open().catch(report)
  function update(next: SystemInfo) {
    if (closed) return
    info = next
    refresh?.()
  }
  return { dispose, update }
}
