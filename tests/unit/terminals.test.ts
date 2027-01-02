import { afterAll, afterEach, expect, mock, test } from 'bun:test'
import { RuntimeFileError, RuntimeFileFailure } from '@waffle-os/runtime'
import type { Session, ShellFailure } from '../../src/session/session'
import { INITIAL_GRID } from '../../src/session/terminal-display'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { INPUT_QUEUE_FULL, WasiErrno } from '../../src/session/terminal-io'
import { routeInput, type TerminalPort } from '../../src/terminal/input'
import { TerminalStyles } from '../../src/terminal/appearance'
import { TerminalPicture } from '../../src/terminal/picture'
import type { openTerminal as openRealTerminal } from '../../src/terminal/terminal'
import type { StageContext } from '../../src/ui/stage'
import { consoleFailed } from '../../src/ui/terminal-failure'
import { installPageGlobals } from './fixtures/page-globals'
import {
  fakePrepared,
  openControlledFakeTerminal,
  prepareControlledFakeTerminal,
  setFakeTerminalPreparer,
} from './fixtures/desktop'
import { bindTyping } from '../../src/terminal/typing'
import type { EarlyInput } from '../../src/ui/early-input'
import { DesktopChoices } from '../../src/ui/shell/desktop-windows'
import type { ShellUiContext } from '../../src/ui/shell/ui'
import { DesktopOutputs } from '../../src/ui/shell/outputs'
import type { ShellWm, TerminalWindowOptions } from '../../src/ui/shell/wm'
import { createSecondaryDesktop, stubDesktopWindowApis } from './ui/desktop-test-helpers'
import type { Terminals as TerminalsType } from '../../src/ui/terminals'
import { DismissReason, LayerKind, MAIN_OUTPUT, WindowKind, WmCommandKind } from '../../src/wm'
import { defaultWindowParts } from '../../src/wm/defaults'
import { parserOutput } from './fixtures/terminal-display'
import { changed, follower, geometry, reply } from './fixtures/terminal-view'
import { FakeDocument, FakeEvent, type FakeElement } from './wm/fake-dom'
import { addTerminal, createViews, fakeFooter } from './wm/harness'

const { Starting, Ready, Ended } = ShellReadiness
const BOOT_ID = 3

function view(
  mount: HTMLElement,
  inputEnabled = () => true,
  field = mount.ownerDocument.createElement('textarea'),
) {
  if (!field.parentElement) mount.append(field)
  const keys = () => ({ reset: mock(() => {}) })
  const output = parserOutput(
    () => {},
    () => {
      terminal.keys.reset()
      terminal.keys = keys()
    },
  )
  const terminal = Object.assign(output, {
    mount,
    inputField: () => field,
    focus: mock(() => field.focus()),
    keys: keys(),
    setInputEnabled: mock((_enabled: boolean, _options?: { keepIdleFocus?: boolean }) => {}),
    inputEnabled,
    type: mock(() => {}),
    write: mock(async (_bytes: Uint8Array) => {}),
    release: mock(() => {}),
    show: mock(() => {}),
    dispose: mock(() => field.remove()),
  })
  return terminal
}

// A real view needs a canvas and a font.
const openView = (mount: HTMLElement, port: Parameters<typeof openRealTerminal>[1]) =>
  Promise.resolve(view(mount, port.inputEnabled))
const openTerminal = mock(openView)
afterEach(() => {
  openTerminal.mockImplementation(openView)
})
await mock.module('../../src/terminal/terminal', () => ({
  openTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))
// Bun keeps module replacements across files, including already imported page fixtures.
afterAll(async () => {
  await mock.module('../../src/terminal/terminal', () => ({
    openTerminal: openControlledFakeTerminal,
    prepareTerminal: prepareControlledFakeTerminal,
  }))
})
afterEach(() => setFakeTerminalPreparer())
const { Terminals } = await import('../../src/ui/terminals')
const { openConsole } = await import('../../src/ui/console-terminal')
const { consoleTarget } = await import('../../src/ui/console')

/** One terminal's `TerminalIo`, as far as its shell's signal and its typing go. */
class FakeIo {
  readiness: ShellReadiness = Starting
  readonly #settled = Promise.withResolvers<ShellReadiness>()
  readonly ready = this.#settled.promise
  readonly sent: string[] = []
  attached = true
  output: unknown

  send(bytes: Uint8Array): Promise<void> {
    this.sent.push(new TextDecoder().decode(bytes))
    return Promise.resolve()
  }

  resize(): void {}

  async settle(readiness: ShellReadiness): Promise<void> {
    this.readiness = readiness
    this.#settled.resolve(readiness)
    await this.ready
  }
}

/** A terminal the session was asked for, which opens or is refused when the test says. */
interface Request {
  readonly io: FakeIo
  readonly callbacks: Parameters<Session['openExtraTerminal']>[1]
  closed: boolean
  open(): Promise<void>
  /** Throws `error`, or gives no reason. */
  refuse(error?: string): Promise<void>
  failShell(message: string, errno?: number, file?: RuntimeFileError): void
}

/** Lets the code under test take its next steps. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

interface BootOptions {
  readonly inputEnabled?: () => boolean
  /** Whether the user sees the windows. */
  readonly isShown?: () => boolean
  readonly doc?: FakeDocument
  readonly outputs?: DesktopOutputs
}

/** The terminals of a live boot, and each change of the shell in view they reported. */
function boot({
  inputEnabled = () => true,
  isShown = () => true,
  doc = new FakeDocument(),
  outputs,
}: BootOptions = {}) {
  const requests: Request[] = []
  const firstClosed = mock(() => Promise.resolve())
  const changes: ShellReadiness[] = []
  const state = { phase: Phase.Ready, bootId: BOOT_ID, closing: false }
  const console = new FakeIo()
  const session = {
    canRequestTerminal: true,
    terminalOpenError: undefined as string | undefined,
    state,
    console,
    openExtraTerminal: (
      _geometry: unknown,
      callbacks: Parameters<Session['openExtraTerminal']>[1],
    ) => {
      const answer = Promise.withResolvers<unknown>()
      const request: Request = {
        callbacks,
        io: new FakeIo(),
        closed: false,
        open: async () => {
          answer.resolve({
            io: request.io,
            close: () => {
              request.closed = true
              return Promise.resolve()
            },
          })
          await settled()
        },
        failShell: (message, errno, file) => {
          callbacks.onFailed?.(message, { errno, file })
          callbacks.onExited()
        },
        refuse: async (error) => {
          if (error) answer.reject(new Error(error))
          else answer.resolve(null)
          await settled()
        },
      }
      requests.push(request)
      return answer.promise
    },
    get firstShell() {
      return {
        ready: console.ready,
        open: session.openExtraTerminal,
        resize: console.resize,
        close: firstClosed,
      }
    },
  }
  const open: string[] = []
  const titles = new Map<string, string>()
  const engine = { focusedId: null as string | null }
  const mounts = new Map<string, HTMLElement>()
  const refusals: string[] = []
  const downloads: string[] = []
  const reports: string[] = []
  const focus = (id: string | null) => {
    engine.focusedId = id
    if (id !== null) terminals.focus(id)
    terminals.checkShell()
  }
  const wm = {
    engine,
    views: {
      mountOf: (id: string) => mounts.get(id),
      isShown,
      onShownChange: () => {},
    },
    outputs:
      outputs ??
      new DesktopOutputs(doc.body as unknown as HTMLElement, new AbortController().signal),
    addTerminal: ({ id, title, mount }: TerminalWindowOptions) => {
      mounts.set(id, mount)
      titles.set(id, title)
      open.push(id)
      focus(id)
    },
    removeWindow: (id: string) => {
      mounts.delete(id)
      titles.delete(id)
      open.splice(open.indexOf(id), 1)
      if (engine.focusedId === id) focus(open.at(-1) ?? null)
    },
  }
  const stage = doc.createElement('div')
  doc.body.append(stage)
  const terminals: TerminalsType = new Terminals({
    consoleMount: stage as unknown as HTMLElement,
    binding: () => undefined,
    hasPrompt: () => false,
    document: doc as unknown as Document,
    inputEnabled,
    session: () => session as unknown as Session,
    wm: wm as unknown as ShellWm,
    controlChanged: () => {},
    shellChanged: (readiness) => changes.push(readiness),
    refused: (message) => refusals.push(message),
    downloadFailed: (advice) => downloads.push(advice),
    report: (message) => reports.push(message),
  })
  terminals.awaitFirst()
  terminals.newBoot(BOOT_ID)
  return {
    doc,
    wm,
    terminals,
    session,
    requests,
    changes,
    state,
    console,
    stage,
    firstClosed,
    open,
    titles,
    focus,
    refusals,
    downloads,
    reports,
  }
}

const encode = (text: string) => new TextEncoder().encode(text)
const type = (input: EarlyInput | undefined, text: string) => input?.write(encode(text))

test('a window is there at once, and only its own terminal takes what was typed for it', async () => {
  const { terminals, requests, open } = boot()
  await type(terminals.first, 'echo first\r')
  const firstWindow = terminals.openFirst()
  expect(open).toEqual(['terminal-1'])
  expect(terminals.first).toBeUndefined()
  const secondWindow = terminals.open()
  expect(open).toEqual(['terminal-1', 'terminal-2'])
  await settled()

  await requests[1]!.open()
  await requests[0]!.refuse()
  expect(await firstWindow).toBeNull()
  expect(await secondWindow).toBe('terminal-2')
  expect(open).toEqual(['terminal-2'])
  expect(requests[1]!.io.sent).toEqual([])
})

test('ordinary refusals keep their reason and a closed window stays silent', async () => {
  const { terminals, requests, refusals, focus } = boot()
  for (let opened = 0; opened < 3; opened++) void terminals.open()
  await settled()
  focus('wayland-1')
  await requests[0]!.refuse('No tty left')
  expect(refusals).toEqual(['Terminal 1 could not open. No tty left.'])
  await requests[1]!.refuse()
  expect(refusals).toEqual([
    'Terminal 1 could not open. No tty left.',
    'Terminal 2 could not open.',
  ])
  // The user closed this one first.
  await terminals.close('terminal-3')
  await requests[2]!.refuse('No tty left')
  expect(refusals).toHaveLength(2)
})

test('refusals out of order leave open windows alone and return their numbers in order', async () => {
  const { terminals, requests, titles } = boot()
  const openings = Array.from({ length: 4 }, () => terminals.open())
  await settled()
  await requests[3]!.open()
  await requests[0]!.refuse()
  await requests[2]!.refuse()
  await requests[1]!.open()
  expect(await Promise.all(openings)).toEqual([null, 'terminal-2', null, 'terminal-4'])
  expect(Array.from(titles)).toEqual([
    ['terminal-2', 'Terminal 2'],
    ['terminal-4', 'Terminal 4'],
  ])
  await terminals.close('terminal-2')
  const next = Array.from({ length: 3 }, () => terminals.open())
  await settled()
  for (const request of requests.slice(4)) await request.open()
  await Promise.all(next)
  expect(Array.from(titles.values())).toEqual([
    'Terminal 4',
    'Terminal 1',
    'Terminal 3',
    'Terminal 5',
  ])
})

test('shutdown cancels new windows quietly but keeps the reason for a real startup failure', async () => {
  const { terminals, requests, session, refusals, open } = boot()
  const first = terminals.open()
  const waiting = terminals.open()
  await settled()
  await requests[0]!.open()
  await first
  session.canRequestTerminal = false
  await requests[1]!.refuse()
  expect(await waiting).toBeNull()
  expect(await terminals.open()).toBeNull()
  expect(requests).toHaveLength(2)
  expect(refusals).toEqual([])
  requests[0]!.failShell('Missing shell')
  expect(refusals).toEqual(['Terminal 1 could not open. Missing shell.'])
  expect(open).toEqual([])
})

test('shell startup failures use the WASI code even if the text says otherwise', async () => {
  const { terminals, requests, refusals, open } = boot()
  const full =
    "There's no room for another terminal. Close a terminal, app or running program and try again."
  for (const code of [6, 48, undefined]) {
    const opening = terminals.open()
    await settled()
    const request = requests.at(-1)!
    await request.open()
    await opening
    request.failShell('fork failed: errno=6', code)
    expect(open).toEqual([])
  }
  expect(refusals).toEqual([full, full, 'Terminal 1 could not open. fork failed: errno=6.'])

  const first = terminals.open()
  await settled()
  await requests.at(-1)!.open()
  await first
  const second = terminals.open()
  await settled()
  await requests.at(-1)!.open()
  await second
  requests.at(-1)!.failShell('fork failed: errno=6', 6)
  expect(refusals.at(-1)).toBe(full)
})

const RETRY = 'The shell could not start. Check your connection and try again.'
const RELOAD = 'The shell could not start. The site did not send a file it needs. Reload the page.'

for (const reason of Object.values(RuntimeFileFailure)) {
  const advice = reason === RuntimeFileFailure.UNREACHABLE ? RETRY : RELOAD
  test(`a shell without its download (${reason}) gives the advice for it`, async () => {
    const { terminals, requests, refusals, downloads } = boot()
    const file = new RuntimeFileError(new URL('https://waffle.test/wafflify.wasm'), reason)
    const failure: ShellFailure = { error: 'fork failed: errno=29', errno: WasiErrno.EIO, file }
    const opening = terminals.open()
    await settled()
    await requests[0]!.open()
    await opening
    requests[0]!.failShell(failure.error, failure.errno, file)
    expect(downloads).toEqual([advice])
    expect(refusals).toEqual([])
    expect(consoleFailed(failure)).toBe(advice)
  })
}

test('a console shell with too little memory or too many programs says what helps', () => {
  const memory = { error: 'fork failed: errno=48', errno: WasiErrno.ENOMEM }
  const closeTabs =
    'The shell could not start. There is not enough memory. Close other tabs and try again.'
  expect(consoleFailed(memory)).toBe(closeTabs)
  const busy = { error: 'fork failed: errno=6', errno: WasiErrno.EAGAIN }
  expect(consoleFailed(busy)).toBe(
    'The shell could not start. Too many programs are running. Try again.',
  )
  const unknown = { error: 'fork failed: errno=29', errno: WasiErrno.EIO }
  expect(consoleFailed(unknown)).toBe('The shell could not start. fork failed: errno=29.')
})

test('Terminal 1 takes the typing and the keyboard from the stage', async () => {
  const { terminals, requests, stage, doc } = boot()
  terminals.focusStage()
  const field = doc.activeElement!
  expect(stage.contains(field)).toBe(true)
  const enter = new FakeEvent('keydown', { key: 'Enter', code: 'Enter' })
  field.dispatchEvent(enter)
  terminals.keyTarget(null)!.keys.press('Tab')
  const opened = terminals.openFirst()
  // The window is on the page, so the next key already belongs to it.
  const next = doc.activeElement!
  expect(next).not.toBe(field)
  expect(field.isConnected).toBe(false)
  next.dispatchEvent(new FakeEvent('keydown', { key: 'Enter', code: 'Enter' }))
  await settled()
  const terminal = terminals.visible('terminal-1')!
  const borrowed = terminal.inputField() as unknown as FakeElement
  expect(doc.activeElement).toBe(borrowed)
  borrowed.value = 'raw'
  borrowed.dispatchEvent(new FakeEvent('input'))
  expect(terminal.type).not.toHaveBeenCalled()
  expect(requests[0]!.io.sent).toBeEmpty()
  await requests[0]!.open()
  expect(await opened).toBe('terminal-1')
  expect(terminal.type).toHaveBeenCalledTimes(4)
  expect(terminal.type).toHaveBeenLastCalledWith({ type: 'text', data: 'raw' })
  expect(doc.activeElement).toBe(borrowed)
  terminals.focusStage()
  expect(stage.children).toHaveLength(0)
})

test('typing on the stage goes nowhere once no shell is on its way', async () => {
  const { terminals, requests, stage } = boot()
  await type(terminals.first, 'echo stale')
  terminals.forgetFirst()
  expect(stage.children).toHaveLength(0)
  expect(terminals.first).toBeUndefined()
  terminals.awaitFirst()
  expect(stage.children).toHaveLength(1)
  void terminals.openFirst()
  await settled()
  await requests[0]!.open()
  expect(requests[0]!.io.sent).toEqual([])
})

test('the first window opens without init, and closed before its port it ends its shell', async () => {
  const { terminals, requests, session, firstClosed, refusals } = boot()
  session.terminalOpenError = 'No connection'
  const opened = terminals.openFirst()
  await settled()
  expect(requests).toHaveLength(1)
  expect(refusals).toEqual([])
  await terminals.close('terminal-1')
  expect(firstClosed).toHaveBeenCalledTimes(1)
  await requests[0]!.refuse()
  expect(await opened).toBeNull()
  expect(refusals).toEqual([])
})

test('a first window whose view fails says so and ends its shell', async () => {
  const { terminals, firstClosed, refusals, open } = boot()
  openTerminal.mockRejectedValueOnce(new Error('No GPU'))
  expect(await terminals.openFirst()).toBeNull()
  expect(refusals).toEqual(['Terminal 1 could not open. No GPU.'])
  expect(firstClosed).toHaveBeenCalledTimes(1)
  expect(open).toEqual([])
})

/** Notes the mounts of the terminals made ahead, and which of those are disposed. */
function madeAhead() {
  const mounts: HTMLElement[] = []
  const disposed: HTMLElement[] = []
  setFakeTerminalPreparer(async (mount) => {
    mounts.push(mount)
    return fakePrepared(mount, () => disposed.push(mount))
  })
  return { mounts, disposed }
}

test('only the next window takes the terminal made ahead, with its mount', async () => {
  const { terminals, wm } = boot()
  const { mounts, disposed } = madeAhead()
  await terminals.prepare()
  const [mount] = mounts
  expect(mount!.inert).toBe(true)
  expect(mount!.dataset.terminalId).toBeUndefined()
  openTerminal.mockClear()
  void terminals.openFirst()
  void terminals.open()
  await settled()
  const taken = openTerminal.mock.calls.map(([, port]) => port.prepared?.mount)
  expect(taken).toEqual([mount, undefined])
  for (const [, port] of openTerminal.mock.calls) {
    expect(port.initial).toEqual(INITIAL_GRID)
    expect(port.rendererMode).toBeUndefined()
    expect(port.picture).toBe(TerminalPicture)
  }
  expect(wm.views.mountOf('terminal-1')).toBe(mount)
  expect(mount!.className).toBe('wos-terminal-mount')
  expect(mount!.inert).toBe(false)
  expect(disposed).toEqual([])
})

test('a terminal made ahead goes with its window or the page', async () => {
  const { terminals, session } = boot()
  const { mounts, disposed } = madeAhead()
  await terminals.prepare()
  session.terminalOpenError = 'No connection'
  await terminals.open()
  expect(disposed).toEqual([mounts[0]!])

  await terminals.prepare()
  const late = terminals.prepare()
  terminals.dispose()
  await late
  expect(disposed).toEqual(mounts)
  expect(mounts.map((mount) => mount.isConnected)).toEqual([false, false, false])
})

test('Terminal 1 takes what was typed before it, ahead of the rest', async () => {
  const { terminals, requests } = boot()
  await type(terminals.first, 'echo early\r')
  const opened = terminals.openFirst()
  await settled()
  await requests[0]!.open()
  expect(await opened).toBe('terminal-1')
  expect(requests[0]!.io.sent).toEqual(['echo early\r'])
})

const launch = { title: 'Shell', command: '/bin/sh && exit' }

test('a launch is the first edit and shares the terminal title and typing queue', async () => {
  const { terminals, requests, titles } = boot()
  const opening = terminals.open(MAIN_OUTPUT, launch)
  await settled()
  const { writeInput } = openTerminal.mock.calls.at(-1)![1]
  const request = requests[0]!
  await writeInput(encode('first'))
  expect(request.callbacks.title).toBe(launch.title)
  await request.open()
  expect(titles.get((await opening)!)).toBe(launch.title)
  await writeInput(encode('later'))
  expect(request.io.sent).toEqual(['/bin/sh && exit\r', 'first', 'later'])
  terminals.dispose()
})

test('Ctrl+C can take back the launch before the port opens', async () => {
  const { terminals, requests } = boot()
  const opening = terminals.open(MAIN_OUTPUT, launch)
  await settled()
  const { writeInput } = openTerminal.mock.calls.at(-1)![1]
  await writeInput(encode('discard me'))
  await writeInput(encode('\x03kept\r'))
  await requests[0]!.open()
  await opening
  expect(requests[0]!.io.sent).toEqual(['\x03kept\r'])
  terminals.dispose()
})

test('closing or losing a window before its port opens drops the launch and queued input', async () => {
  const { terminals, requests, open } = boot()
  for (const end of ['close', 'exit', 'shutdown']) {
    const opening = terminals.open(MAIN_OUTPUT, launch)
    await settled()
    const { writeInput } = openTerminal.mock.calls.at(-1)![1]
    const request = requests.at(-1)!
    await writeInput(encode('lost'))
    if (end === 'close') await terminals.close(open[0]!)
    if (end === 'exit') request.callbacks.onExited()
    if (end === 'shutdown') terminals.disposeWindows()
    await request.open()
    await opening
    expect(request.io.sent).toEqual([])
    expect(open).toEqual([])
  }
  terminals.dispose()
})

test('a guarded close waits for consent and is cancelled by an independent exit', async () => {
  const { terminals, requests, open } = boot()
  const answer = Promise.withResolvers<boolean>()
  const confirmClose = mock((_signal: AbortSignal) => answer.promise)
  const opening = terminals.open(MAIN_OUTPUT, { ...launch, confirmClose })
  await settled()
  const request = requests[0]!
  await request.open()
  const id = (await opening)!
  const closing = terminals.close(id)
  await terminals.close(id)
  expect(confirmClose).toHaveBeenCalledTimes(1)
  expect(request.closed).toBe(false)
  expect(open).toEqual([id])
  request.callbacks.onExited()
  expect(confirmClose.mock.calls[0]![0].aborted).toBe(true)
  answer.resolve(true)
  await closing
  expect(request.closed).toBe(false)
  expect(open).toEqual([])
  terminals.dispose()
})

test('cancelling a terminal close leaves the program running until the next confirmed close', async () => {
  const { terminals, requests, open } = boot()
  const confirmClose = mock(async () => true).mockResolvedValueOnce(false)
  const opening = terminals.open(MAIN_OUTPUT, { ...launch, confirmClose })
  await settled()
  const request = requests[0]!
  await request.open()
  const id = (await opening)!
  await terminals.close(id)
  expect(open).toEqual([id])
  expect(request.closed).toBe(false)
  await terminals.close(id)
  expect(request.closed).toBe(true)
  expect(open).toEqual([])
  terminals.dispose()
})

test('a promptless window reports refused typing without printing or starting the shell', async () => {
  const { terminals, requests, reports, open } = boot()
  terminals.first!.refused()
  await type(terminals.first, 'kept\r')
  const opening = terminals.openFirst()
  await settled()
  const request = requests[0]!
  await request.open()
  const terminal = terminals.visible(await opening)!
  expect(reports).toEqual([INPUT_QUEUE_FULL])
  expect(request.io.sent).toEqual(['kept\r'])
  expect(terminal.write).not.toHaveBeenCalled()
  expect(terminals.shell).toBe(Starting)
  expect(open).toEqual(['terminal-1'])
  terminals.dispose()
})

test('live errors leave guest bytes and window lifetime to the port', async () => {
  const { terminals, requests, reports, refusals, open } = boot()
  const opening = terminals.open()
  await settled()
  const request = requests[0]!
  await request.open()
  const terminal = terminals.visible(await opening)!
  const port = openTerminal.mock.calls.at(-1)![1]
  await request.io.settle(Ready)
  const first = encode('one\r')
  const next = encode('\ntwo\nthree\r')
  await request.callbacks.output.write(first)
  port.report(new Error('Reply queue full.'))
  await request.callbacks.output.write(next)
  request.callbacks.onFailed?.('Output failed')
  expect(reports).toEqual(['Reply queue full.', 'Output failed'])
  expect(refusals).toEqual([])
  expect(terminal.write).toHaveBeenCalledTimes(2)
  expect(terminal.write).toHaveBeenNthCalledWith(1, first)
  expect(terminal.write).toHaveBeenNthCalledWith(2, next)
  expect(open).toEqual(['terminal-1'])
  expect(terminals.shell).toBe(Ready)
  request.callbacks.onExited()
  port.report(new Error('Late failure'))
  request.callbacks.onFailed?.('Old output')
  expect(reports).toHaveLength(2)
  expect(terminal.dispose).toHaveBeenCalledTimes(1)
  expect(open).toEqual([])
})

test('a boot that stops takes its opening windows and their typing with it', async () => {
  const { terminals, requests, open, changes } = boot()
  await type(terminals.first, 'echo stale\r')
  const opened = terminals.openFirst()
  await settled()
  terminals.disposeWindows()
  expect(open).toEqual([])
  await requests[0]!.open()
  expect(await opened).toBeNull()
  expect(requests[0]!.closed).toBe(true)
  expect(requests[0]!.io.sent).toEqual([])
  expect(changes).toEqual([])

  // The next boot's Terminal 1 starts with nothing typed for it.
  terminals.newBoot(BOOT_ID)
  terminals.awaitFirst()
  const next = terminals.openFirst()
  await settled()
  await requests[1]!.open()
  expect(await next).toBe('terminal-1')
  expect(requests[1]!.io.sent).toEqual([])
})

test('closing the only terminal, ready or not, leaves no shell until another one is ready', async () => {
  const { terminals, requests, changes } = boot()
  const opened = terminals.open()
  await settled()
  await requests[0]!.open()
  await opened
  expect(changes).toEqual([])
  await requests[0]!.io.settle(Ready)
  expect(changes).toEqual([Ready])
  await terminals.close('terminal-1')
  expect(changes).toEqual([Ready, Ended])

  void terminals.open()
  expect(changes).toEqual([Ready, Ended, Starting])
  await settled()
  // Closed while it starts, its late answer changes nothing.
  await terminals.close('terminal-2')
  expect(changes).toEqual([Ready, Ended, Starting, Ended])
  await requests[1]!.open()
  expect(requests[1]!.closed).toBe(true)
  await requests[1]!.io.settle(Ready)
  expect(changes).toEqual([Ready, Ended, Starting, Ended])
})

test('the shell in view is the focused terminal, and closing it shows the next one', async () => {
  const { terminals, requests, changes, focus } = boot()
  void terminals.open()
  await settled()
  await requests[0]!.open()
  await requests[0]!.io.settle(Ready)
  void terminals.open()
  expect(changes).toEqual([Ready, Starting])
  focus('terminal-1')
  expect(changes).toEqual([Ready, Starting, Ready])
  await terminals.close('terminal-1')
  expect(changes).toEqual([Ready, Starting, Ready, Starting])
  await settled()
  await requests[1]!.open()
  await requests[1]!.io.settle(Ready)
  expect(changes).toEqual([Ready, Starting, Ready, Starting, Ready])
  // An app in front is no terminal: the one used last still counts.
  focus('wayland-1')
  expect(terminals.shell).toBe(Ready)
})

test('a lost init channel explains a pending request and each new one while Ready', async () => {
  const { terminals, requests, session, refusals, open } = boot()
  const waiting = terminals.open()
  await settled()
  session.terminalOpenError = 'The connection to init is gone.'
  await requests[0]!.refuse()
  expect(await waiting).toBeNull()
  expect(await terminals.open()).toBeNull()
  const message = 'Terminal 1 could not open. The connection to init is gone.'
  expect(refusals).toEqual([message, message])
  expect(requests).toHaveLength(1)
  expect(open).toEqual([])
})

test('a pending terminal keeps accepted typing and output across a presentation swap', async () => {
  let enabled = true
  const { doc, terminals, requests, open } = boot({ inputEnabled: () => enabled })
  const opening = terminals.openFirst()
  const field = doc.activeElement!
  expect(field.tagName).toBe('TEXTAREA')
  const enter = { key: 'Enter', code: 'Enter' }
  field.dispatchEvent(new FakeEvent('keydown', enter))
  enabled = false
  terminals.setInputEnabled(false)
  expect(doc.activeElement).toBeNull()
  field.dispatchEvent(new FakeEvent('keydown', enter))
  terminals.keyTarget('terminal-1')!.keys.press('Tab')
  const outside = doc.createElement('input')
  outside.focus()
  await settled()
  const terminal = terminals.visible('terminal-1')!
  expect(terminal.type).not.toHaveBeenCalled()
  expect(terminal.focus).not.toHaveBeenCalled()
  const request = requests[0]!
  expect(request.callbacks.cancelled?.()).toBe(false)
  await request.open()
  expect(await opening).toBe('terminal-1')
  expect(terminal.type).toHaveBeenCalledTimes(1)
  const bytes = encode('output')
  await request.callbacks.output.write(bytes)
  expect(terminal.write).toHaveBeenCalledWith(bytes)
  enabled = true
  terminals.setInputEnabled(true)
  expect(doc.activeElement).toBe(outside)
  expect(terminal.focus).not.toHaveBeenCalled()
  terminals.focus('terminal-1')
  expect(terminal.focus).toHaveBeenCalledTimes(1)
  expect(open).toEqual(['terminal-1'])
  expect(request.closed).toBe(false)
  expect(requests).toHaveLength(1)
  const closing = terminals.close('terminal-1')
  expect(terminal.keys.reset).toHaveBeenCalledTimes(1)
  await closing
  request.callbacks.onExited()
  expect(terminal.dispose).toHaveBeenCalledTimes(1)
})

test('an old exit, failure or output cannot touch a reused window number', async () => {
  const { terminals, requests, open, refusals, state } = boot()
  const opening = terminals.open()
  await settled()
  const old = requests[0]!
  await old.open()
  const id = await opening
  const first = terminals.visible(id)!
  terminals.disposeWindows()
  terminals.newBoot(++state.bootId)
  const next = terminals.open()
  await settled()
  const current = requests[1]!
  await current.open()
  expect(await next).toBe(id)
  const replacement = terminals.visible(id)!
  old.failShell('Old failure')
  await old.callbacks.output.write(encode('old output'))
  expect(old.callbacks.cancelled?.()).toBe(true)
  expect(first.dispose).toHaveBeenCalledTimes(1)
  expect(first.write).not.toHaveBeenCalled()
  expect(replacement.write).not.toHaveBeenCalled()
  expect(replacement.dispose).not.toHaveBeenCalled()
  expect(refusals).toEqual([])
  expect(open).toEqual(['terminal-1'])
  current.callbacks.onExited()
  current.callbacks.onExited()
  expect(open).toEqual([])
  expect(replacement.dispose).toHaveBeenCalledTimes(1)
})

test('a hidden window that goes with its boot takes its release along', async () => {
  const doc = new FakeDocument()
  const { terminals, requests } = boot({ doc, isShown: () => false })
  const opening = terminals.open()
  await settled()
  await requests[0]!.open()
  const id = (await opening)!
  terminals.transfers.followShown(id)
  terminals.disposeWindows()
  expect(doc.defaultView.runTimers()).toBe(0)
})

test('a terminal view completed after stop is disposed before requesting a port', async () => {
  const { terminals, requests } = boot()
  const late = view(new FakeDocument().body as unknown as HTMLElement)
  openTerminal.mockResolvedValueOnce(late)
  const opening = terminals.open()
  terminals.disposeWindows()
  expect(await opening).toBeNull()
  expect(requests).toEqual([])
  expect(late.dispose).toHaveBeenCalledTimes(1)
  expect(late.focus).not.toHaveBeenCalled()
})

test('console padding belongs to a single open, including failed setup and disposal', async () => {
  const mount = new FakeDocument().createElement('div')
  let enabled = false
  const options = {
    inputEnabled: () => enabled,
    signal: new AbortController().signal,
    styles: new TerminalStyles(),
    attached: () => false,
    canReply: () => false,
    writeInput: async () => {},
    writeReply: async () => {},
    resize: () => {},
    controlChanged: () => {},
    report: mock((_message: string) => {}),
  }
  const start = () => openConsole(mount as unknown as HTMLElement, options)
  openTerminal.mockRejectedValueOnce(new Error('Failed to open'))
  await expect(start()).rejects.toThrow('Failed to open')
  expect(mount.listenerCount('mousedown')).toBe(0)
  const console = await start()
  const port = openTerminal.mock.calls.at(-1)![1]
  expect(port.initial).toEqual(INITIAL_GRID)
  expect(port.rendererMode).toBe('canvas2d-fill-text')
  expect(port.picture).toBeUndefined()
  port.report(new Error('Console input failed'))
  expect(options.report).toHaveBeenCalledWith('Console input failed')
  expect(console.write).not.toHaveBeenCalled()
  mount.click()
  expect(console.focus).not.toHaveBeenCalled()
  expect(mount.dispatchEvent(new FakeEvent('mousedown'))).toBe(true)
  enabled = true
  expect(mount.dispatchEvent(new FakeEvent('mousedown'))).toBe(false)
  mount.click()
  expect(console.focus).toHaveBeenCalledTimes(1)
  console.dispose()
  port.report(new Error('Late failure'))
  expect(options.report).toHaveBeenCalledTimes(1)
  mount.click()
  expect(console.focus).toHaveBeenCalledTimes(1)
  expect(mount.listenerCount('mousedown')).toBe(0)
  expect(mount.listenerCount('click')).toBe(0)
})

/** A test encoder behind the normal capture listeners, sending to each terminal's own port. */
function typingField(mount: HTMLElement, port: TerminalPort) {
  const field = mount.ownerDocument.createElement('textarea')
  mount.append(field)
  const { signal } = bindTyping(field, port.acceptsEdit!)
  field.addEventListener('keydown', (event) => void port.writeInput(encode(event.key)), { signal })
  field.addEventListener('paste', () => void port.writeInput(encode('paste')), { signal })
  return field
}

function occupiedDesktop() {
  const h = createViews()
  const { engine, views, doc } = h
  stubDesktopWindowApis(doc)
  const outputs = new DesktopOutputs(h.root as unknown as HTMLElement, h.abort.signal)
  const { terminals, requests, wm } = boot({ doc, outputs })
  const sec = createSecondaryDesktop(doc)
  const { output: side } = outputs.attach(sec.child, engine, views, {
    ...defaultWindowParts,
    footer: fakeFooter(h),
  })
  Object.assign(wm, {
    engine,
    views,
    outputs,
    addTerminal({ id, mount, output }: TerminalWindowOptions) {
      views.registerMount(id, mount)
      engine.run([addTerminal(id, { output })])
    },
  })
  const flush = h.onEffect
  h.onEffect = (name) => {
    flush?.(name)
    if (name === 'focusChanged' && engine.focusedId) terminals.focus(engine.focusedId)
  }
  return { terminals, requests, doc, engine, side, close: sec.close }
}

test('the last child returns to an occupied desktop without typing in the shell behind it', async () => {
  const { terminals, requests, doc, engine, side, close } = occupiedDesktop()
  const first = Promise.withResolvers<void>()
  const retry = Promise.withResolvers<void>()
  const paint = Promise.withResolvers<void>()
  const attempts = [first, retry]
  const open = async (mount: HTMLElement, port: TerminalPort) => {
    let field = typingField(mount, port)
    const screen = view(mount, port.inputEnabled, field)
    return Object.assign(screen, {
      inputField: () => field,
      focus: mock(() => field.focus()),
      async moveTo(next: HTMLElement) {
        await attempts.shift()!.promise
        field = typingField(next, port)
      },
      retireRoute() {},
      covered() {},
      prepare: () => paint.promise,
      reveal() {},
    })
  }
  openTerminal.mockImplementationOnce(open).mockImplementationOnce(open)
  for (const output of [MAIN_OUTPUT, side.id]) {
    const started = terminals.open(output)
    await settled()
    await requests.at(-1)!.open()
    await started
  }
  const active = doc.activeElement!
  const edit = () => {
    active.dispatchEvent(new FakeEvent('keydown', { code: 'KeyX', key: 'x' }))
    active.dispatchEvent(new FakeEvent('paste'))
  }
  const sent = () => requests.map((request) => request.io.sent)
  const staleEdit = () => {
    expect(engine.focusedId).toBe('terminal-2')
    expect(doc.activeElement).toBe(active)
    edit()
    expect(sent()).toEqual([[], []])
  }
  close()
  await settled()
  expect(doc.activeElement).toBeNull()
  // Simulate the browser retaining the previous field without a new focusin.
  active.focus()
  staleEdit()
  first.reject(new Error('failed to restore'))
  await settled()
  staleEdit()
  const button = doc.body.findFirst(
    (el) => el.textContent === 'Retry',
  ) as unknown as HTMLButtonElement
  button.onclick!(new FakeEvent('click') as unknown as PointerEvent)
  staleEdit()
  retry.resolve()
  await settled()
  staleEdit()
  paint.resolve()
  await settled()
  expect(engine.focusedId).toBe('terminal-2')
  expect(doc.activeElement).not.toBe(active)
  doc.activeElement!.dispatchEvent(new FakeEvent('keydown', { code: 'KeyB', key: 'b' }))
  engine.run([{ kind: WmCommandKind.Focus, id: 'terminal-1' }])
  expect(doc.activeElement).toBe(active)
  edit()
  expect(sent()).toEqual([['x', 'paste'], ['b']])
})

function display(mount: HTMLElement, port: TerminalPort) {
  const terminal = view(mount, port.inputEnabled)
  const field = terminal.inputField()
  let enabled = true
  const active = () => enabled && terminal.inputEnabled()
  const typing = bindTyping(field, () => active() && (port.acceptsEdit?.() ?? true))
  terminal.setInputEnabled.mockImplementation((value, options) => {
    enabled = value
    if (enabled) return
    typing.retire(options)
    terminal.keys.reset()
  })
  const route = routeInput(port, active)
  const shown = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  terminal.write.mockImplementation(async () => {
    route({ bytes: reply, origin: 'reply' })
    shown.resolve()
    await release.promise
  })
  return { terminal, field: field as unknown as FakeElement, port, route, shown, release, mount }
}

async function mirrorHost(console: boolean, creating?: Promise<void>) {
  const { session, presence, view: remote, opened } = await follower()
  const screens: ReturnType<typeof display>[] = []
  openTerminal.mockImplementation(async (mount, callbacks) => {
    const screen = display(mount, callbacks)
    screens.push(screen)
    if (!console || screens.length > 1) await creating
    return screen.terminal
  })
  const desktop = createViews()
  const { engine, doc, views, abort } = desktop
  const wm = {
    engine,
    views,
    outputs: new DesktopOutputs(doc.body as unknown as HTMLElement, abort.signal),
    addTerminal: ({ id, title, focus, mount, output }: TerminalWindowOptions) => {
      views.registerMount(id, mount)
      engine.run([addTerminal(id, { title, focus, output })])
    },
    removeWindow: (id: string, mount: HTMLElement) => {
      engine.run([{ kind: WmCommandKind.RemoveWindow, id }])
      views.unregisterMount(id, mount)
    },
  }
  const mount = doc.createElement('div') as unknown as HTMLElement
  const attach = () => Object.assign(new AbortController(), { keys: { render() {} } })
  let binding = attach()
  const prompt = { visible: false }
  const terminals = console
    ? undefined
    : new Terminals({
        document: mount.ownerDocument,
        binding: () => binding.signal,
        hasPrompt: () => prompt.visible,
        session: () => session,
        wm: wm as unknown as ShellWm,
        consoleMount: mount,
        controlChanged: () => {},
        shellChanged: () => {},
        refused: () => {},
        downloadFailed: () => {},
        report: () => {},
      })
  const context = {
    roots: { terminal: mount, console: doc.body },
    styles: new TerminalStyles(),
    session: () => session,
    signal: abort.signal,
    binding: () => binding,
    enabled: () => !binding.signal.aborted,
    restoreFocus: () => {},
    bar: prompt,
    shellChanged: () => {},
    controlChanged: () => {},
    report: () => {},
  } as unknown as StageContext
  const stage = console ? consoleTarget.create(context) : undefined
  if (stage) {
    Object.assign(doc, { querySelectorAll: () => [] })
    installPageGlobals({ document: doc })
    await stage.open(abort.signal)
    session.output = stage.output
  }
  terminals?.awaitFirst()
  await terminals?.first?.write(encode('discard'))
  session.onChange = () => {
    if (session.state.phase !== Phase.Following) return
    stage?.follow(session.mirrors)
    terminals?.follow(session.mirrors)
  }
  const grant = remote.terminal('old')
  remote.publish(console ? { console: 'old', extras: [] } : { console: null, extras: ['old'] })
  remote.grant(grant)
  presence.follow()
  await opened
  await settled()
  return {
    session,
    terminals,
    screens,
    grant,
    presence,
    remote,
    engine,
    desktop,
    outputs: wm.outputs,
    doc,
    prompt,
    shell: () => stage?.shell ?? terminals!.shell,
    keyTarget: () => (stage ? stage.keyTarget() : terminals!.keyTarget(engine.focusedId)),
    restoreFocus() {
      stage?.restoreFocus()
      terminals?.restoreMirrorFocus()
    },
    leave() {
      stage?.stopped()
      terminals?.leaveFollowing()
      if (session.state.phase === Phase.Booting) stage?.awaitFirst()
    },
    stage,
    detach() {
      binding.abort()
      stage?.setInputEnabled(false)
      terminals?.setInputEnabled(false)
    },
    attach() {
      binding = attach()
      stage?.setInputEnabled(true)
      terminals?.setInputEnabled(true)
      this.restoreFocus()
    },
  }
}

test('Settings leaves the mirror ready but cannot type for it or hide replay and withdrawal', async () => {
  const h = await mirrorHost(false)
  const { desktop, grant, remote, engine, screens } = h
  const first = screens[0]!
  const next = remote.terminal('next')
  const input = { bytes: encode('x'), origin: 'input' } as const
  try {
    grant.push()
    await first.shown.promise
    first.release.resolve()
    await settled()
    expect(h.shell()).toBe(Ready)
    const keys = first.terminal.keys
    keys.reset.mockClear()
    desktop.mount({ kind: WmCommandKind.AddWindow, id: 'settings', windowKind: WindowKind.App })
    h.terminals!.checkShell()
    expect(keys.reset).toHaveBeenCalledTimes(1)
    expect(h.shell()).toBe(Ready)
    expect(h.keyTarget()).toBeUndefined()
    expect(first.terminal.inputEnabled()).toBe(false)
    first.route(input)

    remote.publish({ console: null, extras: [grant.id, next.id] })
    remote.grant(grant, next)
    await settled()
    const second = screens[1]!
    next.push()
    await second.shown.promise
    expect(h.shell()).toBe(Ready)
    remote.regrant(next)
    await settled()
    expect(engine.focusedId).toBe('settings')
    expect(h.shell()).toBe(Starting)
    expect(h.keyTarget()).toBeUndefined()
    first.route(input)
    second.route(input)
    second.release.resolve()
    await settled()
    expect(h.shell()).toBe(Ready)
    expect(h.keyTarget()).toBeUndefined()
    second.route(input)
    remote.regrant()
    await settled()
    expect(h.shell()).toBe(Ended)
    expect(grant.writes).toBeEmpty()
    expect(next.writes).toBeEmpty()
  } finally {
    for (const screen of screens) screen.release.resolve()
    h.leave()
    desktop.abort.abort()
    await h.session.close()
  }
})

function mirrorPopup(h: Awaited<ReturnType<typeof mirrorHost>>) {
  const { desktop, engine, outputs, doc } = h
  const { terminal, route } = h.screens[0]!
  stubDesktopWindowApis(doc)
  const popup = createSecondaryDesktop(doc)
  const { output, main } = outputs.attach(popup.child, engine, desktop.views, {
    ...defaultWindowParts,
    footer: fakeFooter(desktop),
  })
  const painted = Promise.withResolvers<void>()
  Object.assign(terminal, {
    async moveTo(next: HTMLElement) {
      next.append(next.ownerDocument.adoptNode(terminal.inputField()))
    },
    covered() {},
    prepare: () => painted.promise,
    reveal() {},
    retireRoute() {},
  })
  terminal.inputField().addEventListener('keydown', (event) => {
    route({ bytes: encode(event.key), origin: 'input' })
  })
  return { ...popup, output, main, painted }
}

test('a moved mirror restores typing only in its own document and leaves touch keys on Main', async () => {
  const h = await mirrorHost(false)
  const { doc, desktop, engine, grant, prompt } = h
  const screen = h.screens[0]!
  const { terminal, field, mount } = screen
  const id = engine.focusedId!
  const popup = mirrorPopup(h)
  try {
    grant.push()
    await screen.shown.promise
    h.restoreFocus()
    expect(doc.activeElement).not.toBe(field)
    screen.release.resolve()
    await settled()
    expect(h.keyTarget()?.focus).toBe(terminal.focus)
    doc.body.focus()
    h.restoreFocus()
    expect(doc.activeElement).toBe(field)
    doc.activeElement!.dispatchEvent(new FakeEvent('keydown', { key: 'm', code: 'KeyM' }))
    h.terminals!.transfers.choose(id, mount, popup.output)
    // The emulator has moved its field, but the old mount still owns the WM registration.
    h.terminals!.focus(id)
    h.restoreFocus()
    expect(popup.doc.activeElement).not.toBe(field)
    await settled()
    expect(engine.get(id)?.output).toBe(popup.output.id)
    expect(h.keyTarget()).toBeUndefined()
    h.restoreFocus()
    expect(popup.doc.activeElement).not.toBe(field)
    popup.painted.resolve()
    await settled()
    expect(popup.doc.activeElement).toBe(field)

    const editor = popup.doc.createElement('input')
    popup.doc.body.append(editor)
    editor.focus()
    h.restoreFocus()
    expect(popup.doc.activeElement).toBe(editor)
    popup.doc.body.focus()
    prompt.visible = true
    h.restoreFocus()
    expect(popup.doc.activeElement).toBe(popup.doc.body)
    prompt.visible = false
    popup.doc.focused = false
    h.restoreFocus()
    expect(popup.doc.activeElement).toBe(popup.doc.body)
    popup.doc.focused = true
    const opener = doc.createElement('button')
    doc.body.append(opener)
    opener.focus()
    doc.focused = false
    h.restoreFocus()
    expect(doc.activeElement).toBe(opener)
    expect(popup.doc.activeElement).toBe(field)
    expect(h.keyTarget()).toBeUndefined()
    popup.doc.activeElement!.dispatchEvent(new FakeEvent('keydown', { key: 'p', code: 'KeyP' }))
    await settled()
    expect(grant.writes).toEqual([encode('m'), encode('p')])
    popup.doc.body.focus()
    const current = desktop.views.mountOf(id)!
    desktop.views.unregisterMount(id, current)
    h.restoreFocus()
    expect(popup.doc.activeElement).toBe(popup.doc.body)
  } finally {
    screen.release.resolve()
    popup.painted.resolve()
    h.leave()
    popup.close()
    desktop.abort.abort()
    await h.session.close()
  }
})

for (const primary of [true, false]) {
  test(`a ${primary ? 'console' : 'window'} mirror gates edits before encoding and drops stale input`, async () => {
    const h = await mirrorHost(primary)
    const { session, terminals, screens, grant, remote, engine, doc } = h
    const screen = screens.at(-1)!
    const edit = (type: string) => screen.field.dispatchEvent(new FakeEvent(type))
    if (terminals) expect(terminals.first).toBeUndefined()
    grant.push()
    await screen.shown.promise
    expect(h.shell()).toBe(Starting)
    expect(screen.mount.inert).toBe(true)
    expect(doc.activeElement).not.toBe(screen.field)
    expect(h.keyTarget()).toBeUndefined()
    if (terminals)
      expect(terminals.transfers.available(engine.focusedId!, screen.mount)).toBe(false)
    for (const type of ['keydown', 'paste', 'compositionstart', 'compositionend'])
      expect(edit(type)).toBe(false)
    const user = { bytes: encode('\x03'), origin: 'input' } as const
    screen.route(user)
    screen.release.resolve()
    await settled()
    expect(h.shell()).toBe(Ready)
    expect(screen.mount.inert).toBe(false)
    expect(doc.activeElement).toBe(screen.field)
    const original = h.keyTarget()
    expect(original).toBeDefined()
    if (terminals) expect(terminals.transfers.available(engine.focusedId!, screen.mount)).toBe(true)
    screen.route(user)
    screen.route({ bytes: reply, origin: 'reply' })
    edit('compositionstart')
    screen.field.dispatchEvent(
      new FakeEvent('keydown', { ctrlKey: true, keyCode: 86, code: 'KeyV' }),
    )
    await settled()
    expect(grant.writes).toEqual([user.bytes])

    const next = remote.terminal('old')
    remote.regrant(next)
    screen.route(user)
    await settled()
    const fresh = screens.at(-1)!
    expect(fresh.mount.inert).toBe(true)
    const prompt = doc.createElement('button')
    prompt.focus()
    fresh.release.resolve()
    next.push()
    await settled()
    expect(h.shell()).toBe(Ready)
    expect(h.keyTarget()).not.toBe(original)
    h.restoreFocus()
    expect(doc.activeElement).toBe(prompt)
    prompt.blur()
    h.restoreFocus()
    expect(doc.activeElement).toBe(fresh.field)
    const commit = new FakeEvent('input', { isComposing: true })
    expect(fresh.field.dispatchEvent(commit)).toBe(false)
    expect(fresh.field.dispatchEvent(new FakeEvent('compositionend'))).toBe(false)
    if (primary) {
      expect(edit('paste')).toBe(false)
    }
    if (!primary) {
      expect(screen.terminal.dispose).toHaveBeenCalledTimes(1)
      screen.route(user)
      expect(next.resizes).toEqual([{ cols: 80, rows: 24 }])
    }
    fresh.route(user)
    await settled()
    expect(next.writes).toEqual([user.bytes])
    h.leave()
    if (primary) expect(screens[0]!.mount.inert).toBe(false)
    await session.close()
  })
}

test.each(['idle', 'ime', 'held', 'ending', 'retained', 'refocused'])(
  'promoted console retires %s input with its old grant',
  async (state) => {
    const { session, leave, screens, grant, presence, doc } = await mirrorHost(true)
    const { field, shown, release } = screens[0]!
    try {
      grant.push()
      await shown.promise
      release.resolve()
      await settled()
      expect(doc.activeElement).toBe(field)
      if (state === 'ime' || state === 'ending' || state === 'refocused')
        field.dispatchEvent(new FakeEvent('compositionstart'))
      if (state === 'ending') field.dispatchEvent(new FakeEvent('compositionend'))
      if (state === 'retained') field.value = 'old'
      if (state === 'refocused') {
        field.dispatchEvent(new FakeEvent('keydown', { code: 'AltLeft' }))
        field.blur()
        field.dispatchEvent(new FakeEvent('blur'))
        field.focus()
      }
      if (state === 'held')
        field.dispatchEvent(new FakeEvent('keydown', { ctrlKey: true, keyCode: 86, code: 'KeyV' }))
      const opening = changed(session, () => session.state.phase === Phase.Booting)
      presence.rejoin()
      await opening
      leave()
      expect(doc.activeElement).toBe(state === 'idle' || state === 'refocused' ? field : null)
      expect(field.dispatchEvent(new FakeEvent('compositionend'))).toBe(false)
      if (state === 'held') expect(field.dispatchEvent(new FakeEvent('paste'))).toBe(false)
      expect(field.dispatchEvent(new FakeEvent('keyup', { code: 'KeyV' }))).toBe(false)
      expect(field.dispatchEvent(new FakeEvent('keydown', { code: 'KeyV', repeat: true }))).toBe(
        false,
      )
      expect(field.dispatchEvent(new FakeEvent('keydown', { code: 'KeyC' }))).toBe(true)
      expect(grant.writes).toBeEmpty()
    } finally {
      await session.close()
    }
  },
)

/** Firefox can leave focus on the body after the replay removes inert from the mount. */
async function missedFocus({ console = true, rebind = false } = {}) {
  const h = await mirrorHost(console)
  const screen = h.screens.at(-1)!
  const { doc } = h
  const win = doc.defaultView
  const frames = new Map<number, FrameRequestCallback>()
  let next = 0
  let attempts = 0
  const present = () => {
    for (const [id, paint] of Array.from(frames)) {
      frames.delete(id)
      paint(0)
    }
  }
  Object.assign(win, {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frames.set(++next, callback)
      return next
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  })
  doc.body.append(screen.mount as unknown as FakeElement)
  doc.body.focus()
  const focus = screen.field.focus.bind(screen.field)
  screen.field.focus = () => {
    if (++attempts > 1) focus()
  }
  h.grant.push()
  await screen.shown.promise
  if (rebind) {
    h.detach()
    h.attach()
  }
  screen.release.resolve()
  await settled()
  expect(screen.mount.inert).toBe(false)
  expect(doc.activeElement).toBe(doc.body)
  expect(attempts).toBe(1)
  return { ...h, screen, frames, present, attempts: () => attempts }
}

test.each([
  ['a new presentation attached during replay', { rebind: true }],
  ['a shared window', { console: false }],
])('%s gets the missed focus check', async (_, options) => {
  const h = await missedFocus(options)
  try {
    h.present()
    expect(h.doc.activeElement).toBe(h.screen.field)
    expect(h.attempts()).toBe(2)
    expect(h.frames.size).toBe(0)
    expect(h.grant.writes).toBeEmpty()
  } finally {
    await h.session.close()
  }
})

test('a second focus miss never schedules another frame', async () => {
  const h = await missedFocus()
  try {
    h.screen.field.focus = () => {}
    h.present()
    expect(h.frames.size).toBe(0)
    expect(h.doc.activeElement).toBe(h.doc.body)
  } finally {
    await h.session.close()
  }
})

test('a new grant with the same name cancels the old focus callback', async () => {
  const h = await missedFocus()
  try {
    const [stale] = h.frames.values()
    h.remote.regrant(h.remote.terminal('old'))
    await settled()
    expect(h.frames.size).toBe(0)
    expect(h.screen.mount.inert).toBe(true)
    stale!(0)
    expect(h.attempts()).toBe(1)
  } finally {
    await h.session.close()
  }
})

type MissedFocus = Awaited<ReturnType<typeof missedFocus>>

const interrupts: [string, (h: MissedFocus) => void][] = [
  ['a binding abort', (h) => h.detach()],
  ['leaving the follower', (h) => h.leave()],
  ['terminal teardown', (h) => h.stage!.dispose()],
  [
    'a lost window focus',
    (h) => h.screen.field.ownerDocument.defaultView.dispatchEvent(new FakeEvent('blur')),
  ],
  [
    'a key aimed at the page',
    (h) => h.screen.field.ownerDocument.body.dispatchEvent(new FakeEvent('keydown')),
  ],
  [
    'a pointer press',
    (h) => h.screen.field.ownerDocument.body.dispatchEvent(new FakeEvent('pointerdown')),
  ],
  [
    'hiding the page',
    (h) => h.screen.field.ownerDocument.body.dispatchEvent(new FakeEvent('visibilitychange')),
  ],
  [
    'a field taking and releasing focus',
    (h) => {
      const doc = h.screen.field.ownerDocument
      const field = doc.createElement('input')
      doc.body.append(field)
      field.focus()
      field.dispatchEvent(new FakeEvent('focusin'))
      doc.body.focus()
    },
  ],
]

test.each(interrupts)('%s cancels pending replay focus', async (_, interrupt) => {
  const h = await missedFocus()
  try {
    const [stale] = h.frames.values()
    interrupt(h)
    expect(h.frames.size).toBe(0)
    expect(h.screen.field.ownerDocument.body.listenerCount('focusin')).toBe(0)
    stale!(0)
    expect(h.attempts()).toBe(1)
    expect(h.grant.writes).toBeEmpty()
  } finally {
    await h.session.close()
  }
})

const invalidations: [string, (h: MissedFocus) => void, boolean?][] = [
  [
    'a pending prompt',
    (h) => {
      h.prompt.visible = true
    },
  ],
  [
    'an outside field',
    ({ doc }) => {
      const field = doc.createElement('input')
      doc.body.append(field)
      field.focus()
    },
  ],
  [
    'an inert console',
    (h) => {
      h.screen.mount.inert = true
    },
  ],
  ['a disconnected mount', (h) => h.screen.mount.remove()],
  ['a hidden document', (h) => Object.assign(h.doc, { visibilityState: 'hidden' })],
  ['an inactive document', (h) => Object.assign(h.doc, { focused: false })],
  ['a withdrawn grant', (h) => h.remote.regrant()],
  [
    'a layer opened and closed',
    (h) => {
      const layer = {
        id: 'confirmation',
        kind: LayerKind.Confirm,
        parentId: null,
        connectionGen: null,
        holdsFocus: false,
        dismissOnEscape: true,
        dismissOnOutside: false,
      }
      h.engine.run([{ kind: WmCommandKind.OpenLayer, layer }])
      expect(h.engine.layers).toContain(layer)
      h.engine.run([
        { kind: WmCommandKind.DismissLayer, id: layer.id, reason: DismissReason.Owner },
      ])
      expect(h.engine.layers).toBeEmpty()
    },
    false,
  ],
]

for (const [name, invalidate, console] of invalidations) {
  test(`${name} prevents focus at the next paint`, async () => {
    const h = await missedFocus({ console })
    try {
      invalidate(h)
      h.present()
      expect(h.attempts()).toBe(1)
      expect(h.frames.size).toBe(0)
    } finally {
      await h.session.close()
    }
  })
}

test('a removed offer cannot consume a late display or the same ID on its successor', async () => {
  const creating = Promise.withResolvers<void>()
  const { session, terminals, screens, grant, remote, doc } = await mirrorHost(
    false,
    creating.promise,
  )
  const late = screens.at(-1)!
  const outside = doc.createElement('input')
  outside.focus()
  const next = remote.terminal('old')
  remote.regrant(next)
  await settled()
  creating.resolve()
  await settled()
  expect(late.terminal.dispose).toHaveBeenCalledTimes(1)
  expect(grant.output.locked).toBe(false)
  expect(next.output.locked).toBe(true)
  expect(doc.activeElement).toBe(outside)
  terminals!.leaveFollowing()
  await session.close()
  outside.blur()
})

test('the local display answers through its early binding and late exits cannot close a reused ID', async () => {
  const { terminals, requests, open } = boot()
  const screens: ReturnType<typeof display>[] = []
  openTerminal.mockImplementation(async (mount, callbacks) => {
    const screen = display(mount, callbacks)
    screens.push(screen)
    return screen.terminal
  })
  const opening = terminals.open()
  await settled()
  const request = requests[0]!
  const screen = screens[0]!
  const answers: Uint8Array[] = []
  expect(request.callbacks.title).toBe('Terminal 1')
  request.callbacks.bindReply!(async (bytes) => {
    answers.push(bytes)
  })
  screen.route({ bytes: encode('held'), origin: 'input' })
  screen.route({ bytes: reply, origin: 'reply' })
  expect(request.io.sent).toEqual([])
  expect(answers).toEqual([reply])
  await request.open()
  await opening
  expect(request.io.sent).toEqual(['held'])
  terminals.disposeWindows()
  terminals.newBoot(BOOT_ID)
  const next = terminals.open()
  await settled()
  expect(open).toEqual(['terminal-1'])
  request.callbacks.onExited()
  screen.route({ bytes: reply, origin: 'reply' })
  expect(answers).toEqual([reply])
  expect(open).toEqual(['terminal-1'])
  await requests[1]!.open()
  expect(await next).toBe('terminal-1')
  terminals.disposeWindows()
})

test.each([true, false])(
  'a detached replay waits for a new presentation (console %s)',
  async (console) => {
    const h = await mirrorHost(console)
    const screen = h.screens.at(-1)!
    h.grant.push()
    await screen.shown.promise
    h.detach()
    screen.release.resolve()
    await settled()
    expect(h.shell()).toBe(Ready)
    expect(screen.mount.inert).toBe(false)
    expect(screen.terminal.focus).not.toHaveBeenCalled()
    h.attach()
    expect(h.doc.activeElement).toBe(screen.field)
    expect(h.grant.writes).toBeEmpty()
    await h.session.close()
  },
)

test('a new parser on the same grant retires a Desktop destination and refreshes touch keys', async () => {
  const h = await mirrorHost(false)
  const { grant, engine, screens, outputs, desktop, terminals } = h
  const screen = screens[0]!
  const popup = mirrorPopup(h)
  const id = engine.focusedId!
  const context = {
    wm: { engine, views: desktop.views, outputs },
    active: () => true,
    terminals,
  } as unknown as ShellUiContext
  const choices = new DesktopChoices(context, popup.main, outputs.main)
  try {
    screen.release.resolve()
    grant.push()
    await settled()
    const old = choices.current(id)![0]!
    const keys = h.keyTarget()!.keys
    const parser = screen.terminal.grant!
    const position = { ...geometry, at: 1024, generation: 10, bytes: new Uint8Array() }
    grant.frame({ ...position, isCut: true, isCurrent: false })
    await settled()
    expect(parser.aborted).toBe(true)
    expect(h.shell()).toBe(Starting)
    expect(h.keyTarget()).toBeUndefined()
    expect(screen.mount.inert).toBe(true)
    expect(terminals!.transfers.available(id, screen.mount)).toBe(false)
    grant.frame({ ...position, generation: 11, cols: 120, isCut: false, isCurrent: true })
    await settled()
    expect(h.shell()).toBe(Ready)
    expect(h.keyTarget()!.keys).not.toBe(keys)
    expect(h.keyTarget()!.grant).toBe(screen.terminal.grant)
    expect(screen.terminal.geometry()).toEqual({ columns: 120, rows: geometry.rows })
    expect(grant.resizes).toEqual([screen.terminal.proposal()])
    old.move()
    await settled()
    expect(engine.get(id)?.output).toBe(MAIN_OUTPUT)
    const fresh = choices.current(id)![0]!
    expect(fresh).not.toBe(old)
    fresh.move()
    await settled()
    expect(engine.get(id)?.output).toBe(popup.output.id)
    expect(grant.closes).toBe(0)
    expect(screens).toHaveLength(1)
  } finally {
    screen.release.resolve()
    popup.painted.resolve()
    h.leave()
    popup.close()
    desktop.abort.abort()
    await h.session.close()
  }
})
