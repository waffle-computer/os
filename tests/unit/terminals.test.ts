import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import type { Session } from '../../src/session/session'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import type { View } from '../../src/terminal/terminal'
import type { EarlyKeys } from '../../src/ui/early-keys'
import { HeldInput } from '../../src/ui/held-input'
import type { ShellWm } from '../../src/ui/shell/wm'
import type { Terminals as TerminalsType } from '../../src/ui/terminals'
import { FakeDocument } from './wm/fake-dom'

const { Starting, Ready, Ended } = ShellReadiness
const BOOT_ID = 3

const view = () => ({
  focus: () => {},
  dispose: () => {},
  geometry: () => ({ columns: 80, rows: 24 }),
})

// A real view needs a canvas and a font. Only `terminals.ts` opens one.
await mock.module('../../src/terminal/terminal', () => ({
  openTerminal: () => Promise.resolve(view()),
}))
const { Terminals } = await import('../../src/ui/terminals')

beforeAll(() => Reflect.set(globalThis, 'document', new FakeDocument()))
afterAll(() => Reflect.deleteProperty(globalThis, 'document'))

/** One terminal's `TerminalIo`, as far as its shell's signal goes. */
class FakeIo {
  readiness: ShellReadiness = Starting
  readonly #settled = Promise.withResolvers<ShellReadiness>()
  readonly ready = this.#settled.promise
  readonly sent: string[] = []

  send(bytes: Uint8Array): Promise<void> {
    this.sent.push(new TextDecoder().decode(bytes))
    return Promise.resolve()
  }

  async settle(readiness: ShellReadiness): Promise<void> {
    this.readiness = readiness
    this.#settled.resolve(readiness)
    await this.ready
  }
}

/** The terminals of a live boot, and each change of the shell in view they reported. */
function boot() {
  const ios: FakeIo[] = []
  const changes: ShellReadiness[] = []
  const state = { phase: Phase.Ready, bootId: BOOT_ID, closing: false }
  const console = new FakeIo()
  let refuse = false
  const session = {
    state,
    console,
    openExtraTerminal: () => {
      if (refuse) return Promise.resolve(null)
      const io = new FakeIo()
      ios.push(io)
      return Promise.resolve({ io, close: () => Promise.resolve() })
    },
  }
  const open: string[] = []
  const engine = { focusedId: null as string | null }
  const focus = (id: string | null) => {
    engine.focusedId = id
    if (id !== null) terminals.focus(id)
    terminals.checkShell()
  }
  const wm = {
    engine,
    addTerminal: ({ id }: { readonly id: string }) => {
      open.push(id)
      focus(id)
    },
    removeWindow: (id: string) => {
      open.splice(open.indexOf(id), 1)
      if (engine.focusedId === id) focus(open.at(-1) ?? null)
    },
  }
  const held = new HeldInput()
  const terminals: TerminalsType = new Terminals(view() as unknown as View, {
    session: () => session as unknown as Session,
    held,
    earlyKeys: { catch() {}, replay() {}, drop() {} } as unknown as EarlyKeys,
    wm: wm as unknown as ShellWm,
    controlChanged: () => {},
    shellChanged: (readiness) => changes.push(readiness),
    report: () => {},
  })
  terminals.newBoot(BOOT_ID)
  const refuseTerminals = (refused: boolean) => {
    refuse = refused
  }
  return { terminals, ios, changes, state, console, held, focus, refuseTerminals }
}

test('closing the only terminal, ready or not, leaves no shell until another one is ready', async () => {
  const { terminals, ios, changes } = boot()
  await terminals.open()
  expect(changes).toEqual([])
  await ios[0]!.settle(Ready)
  expect(changes).toEqual([Ready])
  await terminals.close('terminal-1')
  expect(changes).toEqual([Ready, Ended])

  const opening = terminals.open()
  expect(changes).toEqual([Ready, Ended, Starting])
  await opening
  expect(changes).toEqual([Ready, Ended, Starting])
  // Closed while it starts, its late answer changes nothing.
  await terminals.close('terminal-2')
  await ios[1]!.settle(Ready)
  expect(changes).toEqual([Ready, Ended, Starting, Ended])
})

test('the shell in view is the focused terminal, and closing it shows the next one', async () => {
  const { terminals, ios, changes, focus } = boot()
  await terminals.open()
  await ios[0]!.settle(Ready)
  await terminals.open()
  expect(changes).toEqual([Ready, Starting])
  focus('terminal-1')
  expect(changes).toEqual([Ready, Starting, Ready])
  await terminals.close('terminal-1')
  expect(changes).toEqual([Ready, Starting, Ready, Starting])
  await ios[1]!.settle(Ready)
  expect(changes).toEqual([Ready, Starting, Ready, Starting, Ready])
  // An app in front is no terminal: the one used last still counts.
  focus('wayland-1')
  expect(terminals.shell).toBe(Ready)
})

test('typing held for Terminal 1 goes to it, or away if it cannot open', async () => {
  const { terminals, ios, held, refuseTerminals } = boot()
  terminals.holdInput()
  void held.push(new TextEncoder().encode('ls'))
  await terminals.open()
  expect(ios[0]!.sent).toEqual(['ls'])

  await terminals.close('terminal-1')
  terminals.holdInput()
  refuseTerminals(true)
  expect(await terminals.open()).toBeNull()
  expect(terminals.holdingInput).toBe(false)
  expect(terminals.shell).toBe(Ended)
})

test('a stopped boot reports nothing more', async () => {
  const { terminals, ios, changes } = boot()
  await terminals.open()
  terminals.disposeWindows()
  await ios[0]!.settle(Ended)
  expect(changes).toEqual([])
  terminals.newBoot(BOOT_ID)
  expect(terminals.shell).toBe(Starting)
})

test('in Console mode the console is the shell in view', async () => {
  const { terminals, console, changes } = boot()
  terminals.useConsole()
  expect(changes).toEqual([])
  await console.settle(Ready)
  expect(changes).toEqual([Ready])
})
