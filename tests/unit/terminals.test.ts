import { expect, mock, test } from 'bun:test'
import type { Session } from '../../src/session/session'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import type { TerminalPort } from '../../src/terminal/input'
import type { View } from '../../src/terminal/terminal'
import { bindTyping } from '../../src/terminal/typing'
import { EarlyInput } from '../../src/ui/early-input'
import type { ShellWm, TerminalWindowOptions } from '../../src/ui/shell/wm'
import type { Terminals as TerminalsType } from '../../src/ui/terminals'
import { DEFAULT_VIEWPORT, MAIN_OUTPUT, WmCommandKind } from '../../src/wm'
import { defaultWindowParts } from '../../src/wm/defaults'
import { FakeDocument, FakeEvent } from './wm/fake-dom'
import { addTerminal, createViews, fakeFooter } from './wm/harness'

const { Starting, Ready, Ended } = ShellReadiness
const BOOT_ID = 3

const view = (inputEnabled = () => true) => ({
  focus: mock(() => {}),
  keys: { reset: mock(() => {}) },
  setInputEnabled: mock(() => {}),
  inputEnabled,
  type: mock(() => {}),
  notice: mock(() => {}),
  write: mock(() => {}),
  dispose: mock(() => {}),
  geometry: () => ({ columns: 80, rows: 24 }),
})

// A real view needs a canvas and a font. Only `terminals.ts` opens one.
const openTerminal = mock((_mount: HTMLElement, port: TerminalPort) =>
  Promise.resolve(view(port.inputEnabled)),
)
await mock.module('../../src/terminal/terminal', () => ({ openTerminal }))
const { Terminals, openConsole } = await import('../../src/ui/terminals')

/** One terminal's `TerminalIo`, as far as its shell's signal and its typing go. */
class FakeIo {
  readiness: ShellReadiness = Starting
  readonly #settled = Promise.withResolvers<ShellReadiness>()
  readonly ready = this.#settled.promise
  readonly sent: string[] = []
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
  failShell(message: string, errno?: number): void
}

/** Lets the code under test take its next steps. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** The terminals of a live boot, and each change of the shell in view they reported. */
function boot(inputEnabled = () => true, doc = new FakeDocument()) {
  const requests: Request[] = []
  const changes: ShellReadiness[] = []
  const state = { phase: Phase.Ready, bootId: BOOT_ID, closing: false }
  const console = new FakeIo()
  const session = {
    canRequestTerminal: true,
    terminalOpenError: undefined as string | undefined,
    state,
    console,
    writeInput: (bytes: Uint8Array) => console.send(bytes),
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
        failShell: (message, errno) => {
          callbacks.onFailed?.(message, { errno })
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
  }
  const open: string[] = []
  const titles = new Map<string, string>()
  const engine = { focusedId: null as string | null }
  const mounts = new Map<string, HTMLElement>()
  let consoleInFront = false
  let timesNoneOpened = 0
  const refusals: string[] = []
  const focus = (id: string | null) => {
    engine.focusedId = id
    if (id !== null) terminals.focus(id)
    terminals.checkShell()
  }
  const wm = {
    engine,
    views: { mountOf: (id: string) => mounts.get(id) },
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
  const first = new EarlyInput()
  const terminals: TerminalsType = new Terminals(view() as unknown as View, {
    document: doc as unknown as Document,
    inputEnabled,
    session: () => session as unknown as Session,
    first,
    wm: wm as unknown as ShellWm,
    consoleInFront: () => consoleInFront,
    controlChanged: () => {},
    shellChanged: (readiness) => changes.push(readiness),
    refused: (message) => refusals.push(message),
    noneOpened: () => timesNoneOpened++,
    report: () => {},
  })
  terminals.newBoot(BOOT_ID)
  const showConsole = (shown: boolean) => {
    consoleInFront = shown
    terminals.consoleMoved()
  }
  return {
    doc,
    wm,
    terminals,
    session,
    requests,
    changes,
    state,
    console,
    first,
    open,
    titles,
    focus,
    showConsole,
    refusals,
    timesNoneOpened: () => timesNoneOpened,
  }
}

const encode = (text: string) => new TextEncoder().encode(text)
const type = (input: EarlyInput | undefined, text: string) => input?.write(encode(text))

test('a window is there at once, and only its own terminal takes what was typed for it', async () => {
  const { terminals, requests, first, open } = boot()
  await type(first, 'echo first\r')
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
  expect(terminals.consoleTyping).toBeUndefined()
})

test('the console is asked for only when a refusal leaves nothing open', async () => {
  const { terminals, requests, focus, timesNoneOpened } = boot()
  void terminals.openFirst()
  void terminals.open()
  await settled()
  // Another window is still on its way, then open.
  await requests[0]!.refuse()
  expect(timesNoneOpened()).toBe(0)
  await requests[1]!.open()
  void terminals.open()
  await settled()
  await requests[2]!.refuse()
  expect(timesNoneOpened()).toBe(0)

  // The user closed the last one, then one still opening: that is no refusal.
  await terminals.close('terminal-2')
  void terminals.open()
  await settled()
  await terminals.close('terminal-4')
  await requests[3]!.refuse()
  expect(timesNoneOpened()).toBe(0)

  // An app has the keyboard.
  void terminals.open()
  await settled()
  focus('wayland-1')
  await requests[4]!.refuse()
  expect(timesNoneOpened()).toBe(0)

  focus(null)
  void terminals.open()
  await settled()
  await requests[5]!.refuse()
  expect(timesNoneOpened()).toBe(1)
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
  const full = "There's no room for another terminal. Close a terminal or app and try again."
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
})

test('what the console sends once Terminal 1 has the keyboard is for Terminal 1', async () => {
  const { terminals, requests, first, showConsole } = boot()
  await type(first, 'echo ')
  const opened = terminals.openFirst()
  // A word the console committed as it lost the keyboard comes through after.
  await terminals.consoleTyping?.(encode('word'))
  await settled()
  await requests[0]!.open()
  expect(await opened).toBe('terminal-1')
  await terminals.consoleTyping?.(encode(' >>log\r'))
  expect(requests[0]!.io.sent).toEqual(['echo ', 'word', ' >>log\r'])

  // In front, the console types for its own shell.
  showConsole(true)
  expect(terminals.consoleTyping).toBeUndefined()
  showConsole(false)
  expect(terminals.consoleTyping).toBeUndefined()
})

test('Terminal 1 takes what was typed on the console before it, ahead of the rest', async () => {
  const { terminals, requests, first } = boot()
  await type(first, 'echo early\r')
  const opened = terminals.openFirst()
  await settled()
  await requests[0]!.open()
  expect(await opened).toBe('terminal-1')
  expect(requests[0]!.io.sent).toEqual(['echo early\r'])
})

test('a boot that stops takes its opening windows and their typing with it', async () => {
  const { terminals, requests, first, open, changes } = boot()
  await type(first, 'echo stale\r')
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

test('the console in front is the shell in view, until its shell exits', async () => {
  const { terminals, requests, console, changes, showConsole } = boot()
  void terminals.open()
  await settled()
  await requests[0]!.open()
  await requests[0]!.io.settle(Ready)
  await console.settle(Ready)
  expect(changes).toEqual([Ready])
  await terminals.close('terminal-1')
  expect(changes).toEqual([Ready, Ended])
  showConsole(true)
  expect(changes).toEqual([Ready, Ended, Ready])
  terminals.consoleExited()
  expect(changes).toEqual([Ready, Ended, Ready, Ended])
})

test('in Console mode the console is the shell in view', async () => {
  const { terminals, console, changes, first } = boot()
  await type(first, 'ls')
  terminals.useConsole()
  expect(terminals.first).toBeUndefined()
  await settled()
  expect(console.sent).toEqual(['ls'])
  expect(changes).toEqual([])
  await console.settle(Ready)
  expect(changes).toEqual([Ready])
})

test('a lost init channel explains a pending request and each new one while Ready', async () => {
  const { terminals, requests, session, refusals, open } = boot()
  const waiting = terminals.open()
  await settled()
  session.terminalOpenError = 'Init lifecycle channel disconnected.'
  await requests[0]!.refuse()
  expect(await waiting).toBeNull()
  expect(await terminals.open()).toBeNull()
  const message = 'Terminal 1 could not open. Init lifecycle channel disconnected.'
  expect(refusals).toEqual([message, message])
  expect(requests).toHaveLength(1)
  expect(open).toEqual([])
})

test('a pending terminal keeps accepted typing and output across a presentation swap', async () => {
  let enabled = true
  const { doc, terminals, requests, open } = boot(() => enabled)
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
  const terminal = terminals.visible('terminal-1')
  expect(terminal.type).toHaveBeenCalledTimes(1)
  expect(terminal.focus).not.toHaveBeenCalled()
  const request = requests[0]!
  expect(request.callbacks.cancelled?.()).toBe(false)
  await request.open()
  expect(await opening).toBe('terminal-1')
  const bytes = encode('output')
  await request.callbacks.output(bytes)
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
  const first = terminals.visible(id)
  terminals.disposeWindows()
  terminals.newBoot(++state.bootId)
  const next = terminals.open()
  await settled()
  const current = requests[1]!
  await current.open()
  expect(await next).toBe(id)
  const replacement = terminals.visible(id)
  old.failShell('Old failure')
  await old.callbacks.output(encode('old output'))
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

test('a terminal view completed after stop is disposed before requesting a port', async () => {
  const { terminals, requests } = boot()
  const late = view()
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
    session: () => undefined,
    standIn: () => undefined,
    controlChanged: () => {},
  }
  const start = () => openConsole(mount as unknown as HTMLElement, options)
  openTerminal.mockRejectedValueOnce(new Error('Failed to open'))
  await expect(start()).rejects.toThrow('Failed to open')
  expect(mount.listenerCount('mousedown')).toBe(0)
  const console = await start()
  mount.click()
  expect(console.focus).not.toHaveBeenCalled()
  expect(mount.dispatchEvent(new FakeEvent('mousedown'))).toBe(true)
  enabled = true
  expect(mount.dispatchEvent(new FakeEvent('mousedown'))).toBe(false)
  mount.click()
  expect(console.focus).toHaveBeenCalledTimes(1)
  console.dispose()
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
  const { terminals, requests, wm } = boot(() => true, doc)
  const child = new FakeDocument()
  const childLife = new AbortController()
  const side = {
    id: 'desktop-2',
    stage: child.body as unknown as HTMLElement,
    current: () => !childLife.signal.aborted,
    lifetime: childLife.signal,
    name: 'Desktop 2',
  }
  const main = {
    id: MAIN_OUTPUT,
    stage: h.root as unknown as HTMLElement,
    current: () => true,
    lifetime: h.abort.signal,
  }
  engine.run([{ kind: WmCommandKind.AttachOutput, id: side.id, viewport: DEFAULT_VIEWPORT }])
  const output = views.attachOutput(side.id, side.stage, side.lifetime)
  output.present({ ...defaultWindowParts, footer: fakeFooter(h) }, side.lifetime)
  Object.assign(wm, {
    engine,
    views,
    outputs: { main, get: (id: string) => (id === MAIN_OUTPUT ? main : side) },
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
  const close = () => {
    output.retireDocument()
    childLife.abort()
    terminals.transfers.lost(side)
  }
  return { terminals, requests, doc, engine, side, close }
}

test('the last child returns to an occupied desktop without typing in the shell behind it', async () => {
  const { terminals, requests, doc, engine, side, close } = occupiedDesktop()
  const first = Promise.withResolvers<void>()
  const retry = Promise.withResolvers<void>()
  const paint = Promise.withResolvers<void>()
  const attempts = [first, retry]
  const open = async (mount: HTMLElement, port: TerminalPort) => {
    let field = typingField(mount, port)
    return {
      ...view(port.inputEnabled),
      focus: mock(() => field.focus()),
      async moveTo(next: HTMLElement) {
        await attempts.shift()!.promise
        field = typingField(next, port)
      },
      retireRoute() {},
      covered() {},
      prepare: () => paint.promise,
      reveal() {},
    }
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
