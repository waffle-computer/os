import { expect, mock, test } from 'bun:test'
import type { View } from '../../src/terminal/terminal'
import { DesktopChoices } from '../../src/ui/shell/desktop-windows'
import { DesktopOutputs } from '../../src/ui/shell/outputs'
import type { ShellUiContext } from '../../src/ui/shell/ui'
import { TerminalTransfers, type TerminalClient } from '../../src/ui/terminal-transfer'
import { MAIN_OUTPUT } from '../../src/wm'
import { defaultWindowParts } from '../../src/wm/defaults'
import {
  createSecondaryDesktop,
  nextMacrotask,
  stubDesktopWindowApis,
} from './ui/desktop-test-helpers'
import { addTerminal, createViews, fakeFooter } from './wm/harness'

const id = 'shared'

/** Keep the mount and view when the attachment replaces its parser. */
function movingMirror() {
  const h = createViews()
  const { engine, views, doc } = h
  stubDesktopWindowApis(doc)
  const outputs = new DesktopOutputs(h.root as unknown as HTMLElement, h.abort.signal)
  const client: TerminalClient = {
    id,
    mount: h.mount(addTerminal(id)).mount as unknown as HTMLElement,
    view: undefined,
    field: undefined,
  }
  let parser = new AbortController()
  const wm = { engine, views, outputs }
  const transfers = new TerminalTransfers(wm, new Map([[id, client]]), () => !parser.signal.aborted)
  const popup = createSecondaryDesktop(doc)
  const { main, output } = outputs.attach(popup.child, engine, views, {
    ...defaultWindowParts,
    footer: fakeFooter(h),
  })
  const context = {
    wm,
    active: () => true,
    terminals: { transfers, visible: () => client.view },
  } as unknown as ShellUiContext
  const choices = new DesktopChoices(context, main, outputs.main)
  const switchDocument = Promise.withResolvers<void>()
  const paint = Promise.withResolvers<void>()
  const preparing = Promise.withResolvers<void>()
  const reveal = mock(() => {})
  const focus = mock(() => {})
  const moveTo = mock((_mount: HTMLElement, _signal: AbortSignal) => switchDocument.promise)
  const resize = mock((_cols: number) => {})
  client.view = {
    get grant() {
      return parser.signal
    },
    moveTo,
    covered() {},
    prepare() {
      transfers.propose(client, () => resize(95))
      transfers.propose(client, () => resize(113))
      preparing.resolve()
      return paint.promise
    },
    reveal,
    focus,
    show() {},
    release() {},
    retireRoute() {},
  } as unknown as View
  return {
    choices,
    engine,
    client,
    output,
    transfers,
    switchDocument,
    preparing,
    paint,
    moveTo,
    reveal,
    focus,
    resize,
    restart() {
      parser.abort()
      transfers.restart(client)
      parser = new AbortController()
    },
    [Symbol.dispose]() {
      switchDocument.resolve()
      paint.resolve()
      h.abort.abort()
      popup.close()
    },
  }
}

test('a restart invalidates a staged move and the same mount’s old chooser', async () => {
  using h = movingMirror()
  const mount = h.client.mount
  const choice = h.choices.current(id)![0]!
  choice.move()
  const [candidate, signal] = h.moveTo.mock.calls[0]!
  h.restart()
  expect(signal.aborted).toBe(true)
  h.switchDocument.resolve()
  await nextMacrotask()
  expect(h.engine.get(id)?.output).toBe(MAIN_OUTPUT)
  expect(h.client.mount === mount).toBe(true)
  expect(candidate.isConnected).toBe(false)
  expect(h.reveal).not.toHaveBeenCalled()
  expect(h.focus).not.toHaveBeenCalled()
  expect(h.transfers.available(id, mount)).toBe(true)
  choice.move()
  expect(h.moveTo).toHaveBeenCalledTimes(1)
  expect(h.choices.current(id)![0] === choice).toBe(false)
})

test('a restart while drawing keeps the registered destination and drops the old fit and focus', async () => {
  using h = movingMirror()
  h.choices.current(id)![0]!.move()
  h.switchDocument.resolve()
  await h.preparing.promise
  const destination = h.client.mount
  h.restart()
  h.paint.resolve()
  await nextMacrotask()
  expect(h.engine.get(id)?.output).toBe(h.output.id)
  expect(h.client.mount === destination).toBe(true)
  expect(h.output.stage.contains(destination)).toBe(true)
  expect(h.resize).not.toHaveBeenCalled()
  expect(h.reveal).not.toHaveBeenCalled()
  expect(h.focus).not.toHaveBeenCalled()
  expect(h.transfers.available(id, destination)).toBe(true)
})

test('only the final destination proposal survives a completed move', async () => {
  using h = movingMirror()
  h.choices.current(id)![0]!.move()
  h.transfers.propose(h.client, () => h.resize(40))
  h.switchDocument.resolve()
  await h.preparing.promise
  expect(h.resize).not.toHaveBeenCalled()
  h.paint.resolve()
  await nextMacrotask()
  expect(h.resize.mock.calls).toEqual([[113]])
  expect(h.reveal).toHaveBeenCalledTimes(1)
  expect(h.focus).toHaveBeenCalledTimes(1)
})
