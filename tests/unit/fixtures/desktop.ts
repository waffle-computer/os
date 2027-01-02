import { expect, spyOn } from 'bun:test'
import type { Terminal, TerminalDataEvent, TerminalGeneratedInput } from 'ghostty-webgpu'
import type { Session } from '../../../src/session/session'
import { INITIAL_GRID, type TerminalGeometry } from '../../../src/session/terminal-display'
import type { State } from '../../../src/session/state'
import { connectInput } from '../../../src/terminal/input'
import type { openTerminal, PreparedTerminal } from '../../../src/terminal/terminal'
import { FieldEvent } from '../../../src/terminal/typing'
import type { ShellRoots, ShellSlots } from '../../../src/ui/host'
import { SessionStart } from '../../../src/ui/session-start'
import { SHELL_QUERY_PARAM } from '../../../src/ui/shell/mode'
import { ShellMode } from '../../../src/shell-mode'
import { FakeDocument, FakeEvent } from '../wm/fake-dom'
import { installPageGlobals } from './page-globals'
import { firstDisplay, parserOutput } from './terminal-display'
import { encode } from './terminal-view'

/** Use the page's real typing gates. Only the emulator and its renderer are absent. */
export async function openFakeTerminal(
  mount: HTMLElement,
  port: Parameters<typeof openTerminal>[1],
) {
  expect(port.initial).toEqual(INITIAL_GRID)
  const textarea = mount.ownerDocument.createElement('textarea')
  mount.append(textarea)
  let emit: ((data: TerminalDataEvent) => void) | undefined
  const terminal = {
    element: mount,
    textarea,
    focus: () => textarea.focus(),
    connectInput: () => ({ dispose() {} }),
    sendGeneratedInput(generated: TerminalGeneratedInput) {
      if (generated.type === 'text' || generated.type === 'paste') {
        const bytes = typeof generated.data === 'string' ? encode(generated.data) : generated.data
        emit?.({ origin: 'input', bytes })
      }
    },
    onData(listener: (data: TerminalDataEvent) => void) {
      emit = listener
      const send = () => {
        listener({ origin: 'input', bytes: encode(textarea.value) })
        textarea.value = ''
      }
      textarea.addEventListener(FieldEvent.Input, send)
      return {
        dispose: () => {
          if (emit === listener) emit = undefined
          textarea.removeEventListener(FieldEvent.Input, send)
        },
      }
    },
  }
  const connect = () => connectInput(terminal as unknown as Terminal, port)
  let input = connect()
  const output = parserOutput(
    () => port.prepared?.clear(),
    () => {
      input.dispose()
      input = connect()
      input.setInputEnabled(false)
      Object.assign(view, { keys: input.keys, focus: input.focus, type: input.type })
    },
    port.prepared,
  )
  const view = Object.assign(output, {
    mount,
    keys: input.keys,
    focus: input.focus,
    type: input.type,
    inputEnabled: () => input.inputEnabled(),
    inputField: () => input.inputField(),
    setInputEnabled: (...args: Parameters<typeof input.setInputEnabled>) =>
      input.setInputEnabled(...args),
    covered: () => input.covered(),
    reveal: () => input.reveal(),
    retireRoute: () => input.retireRoute(),
    visibleLines: () => [] as readonly string[],
    release() {},
    show() {},
    dispose() {
      input.dispose()
      textarea.remove()
    },
  })
  return view
}

/** A terminal made ahead of its window. It counts as disposed if no window ever took it. */
export function fakePrepared(mount: HTMLElement, disposed = () => {}): PreparedTerminal {
  return { ...firstDisplay().display, mount, dispose: disposed } as unknown as PreparedTerminal
}

type TerminalPreparer = (mount: HTMLElement, signal?: AbortSignal) => Promise<PreparedTerminal>
const prepare: TerminalPreparer = (mount) => Promise.resolve(fakePrepared(mount))
let fakeTerminalPreparer = prepare

export function prepareControlledFakeTerminal(
  mount: HTMLElement,
  _styles: unknown,
  signal: AbortSignal | undefined,
  _request: unknown,
  initial: TerminalGeometry,
) {
  expect(initial).toEqual(INITIAL_GRID)
  return fakeTerminalPreparer(mount, signal)
}

export function setFakeTerminalPreparer(preparer: TerminalPreparer = prepare): void {
  fakeTerminalPreparer = preparer
}

type TerminalOpener = typeof openFakeTerminal
let fakeTerminalOpener: TerminalOpener = openFakeTerminal

export function openControlledFakeTerminal(
  mount: HTMLElement,
  port: Parameters<typeof openTerminal>[1],
) {
  return fakeTerminalOpener(mount, port)
}

export function setFakeTerminalOpener(opener: TerminalOpener = openFakeTerminal): void {
  fakeTerminalOpener = opener
}

export const Scenario = {
  Reboot: 'connecting before the shutdown announcement keeps Boot until a fresh reboot',
  Fresh: 'connecting to a new session boots once with its initial typing',
  Boot: 'connecting after shutdown discards typing before Boot',
  Retry: 'connecting after shutdown discards typing before Retry',
} as const

/** The elements in index.html, with layout and painting held still. */
export function desktopPage() {
  const doc = new FakeDocument()
  const main = doc.createElement('main')
  const stage = doc.createElement('div')
  Object.assign(stage.style, { getPropertyPriority: () => '' })
  const console = doc.createElement('div')
  const terminal = doc.createElement('div')
  const keys = doc.createElement('div')
  const status = doc.createElement('div')
  doc.body.append(main)
  main.append(stage, keys, status)
  stage.append(console)
  console.append(terminal)
  const elements = new Map(
    Object.entries({
      main,
      '#desktop-stage': stage,
      '#console': console,
      '#terminal': terminal,
      '#keys': keys,
      '[role="status"]': status,
    }),
  )
  Object.assign(doc, {
    getElementById: () => null,
    querySelectorAll: () => [],
    querySelector: (selector: string) => elements.get(selector),
  })
  const window = Object.assign(doc.defaultView, {
    dispatchEvent: () => true,
    innerWidth: 960,
    innerHeight: 640,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  })
  class ResizeObserver {
    observe() {}
    disconnect() {}
  }
  const location = new URL('https://example.test/')
  location.searchParams.set(SHELL_QUERY_PARAM, ShellMode.Console)
  installPageGlobals({ document: doc, window, ResizeObserver, location })
  return {
    roots: {
      main: main as unknown as HTMLElement,
      stage: stage as unknown as HTMLElement,
      console: console as unknown as HTMLElement,
      terminal: terminal as unknown as HTMLElement,
    } satisfies ShellRoots,
    slots: {
      status: status as unknown as HTMLElement,
      touchKeys: keys as unknown as HTMLElement,
    } satisfies ShellSlots,
    status,
    type(text: string) {
      const field = terminal.querySelector('textarea')!
      field.value = text
      expect(field.dispatchEvent(new FakeEvent(FieldEvent.Input))).toBe(true)
    },
    banner: () => main.findFirst((el) => el.dataset.confirmId !== undefined)?.dataset.confirmId,
    button: () =>
      main.findFirst((el) => el.dataset.confirmId !== undefined)?.querySelector('button'),
  }
}

/** Minimal Session stub for PageHost lifecycle unit tests. */
export function createStubSession(
  initialState: State,
  hooks: {
    readonly onOpen?: () => void
    readonly onClose?: () => void
    readonly onResize?: () => void
  } = {},
): Session {
  const session = {
    state: initialState,
    canRequestTerminal: false,
    mirrors: undefined,
    confirmations: undefined,
    onChange: undefined as ((state: State) => void) | undefined,
    resize() {
      hooks.onResize?.()
    },
    async close() {
      hooks.onClose?.()
    },
    async open() {
      hooks.onOpen?.()
    },
    async openWayland() {
      throw new Error('unused')
    },
    async checkpoint() {},
    async requestPowerAction() {},
    async resetHome() {},
    async eraseWorkspace() {},
    async startFresh() {},
    async reloadUpdate() {},
    output: undefined,
    onPrimaryExited: undefined,
    onOutputError: undefined,
    onSaveError: undefined,
    onStopping: undefined,
    onBeforeLocalConsole: undefined,
    console: { ready: Promise.resolve('ended'), readiness: 'ended' },
  }
  return session as unknown as Session
}

/** Keep the browser module pending while the console takes typing. */
export async function startConsole(loaded: Promise<Session>) {
  const open = SessionStart.prototype.open
  const opening = Promise.withResolvers<{ connected: Promise<void> }>()
  using startup = spyOn(SessionStart.prototype, 'open')
  startup.mockImplementation(function (this: SessionStart) {
    const connected = open.call(this, () => loaded)
    opening.resolve({ connected })
    return connected
  })
  await import('../../../src/main')
  return await opening.promise
}
