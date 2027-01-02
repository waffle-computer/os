import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import type { Session } from '../../src/session/session'
import { ShellReadiness } from '../../src/session/shell-startup'
import { HaltReason, Phase } from '../../src/session/state'
import { INPUT_CAPACITY, INPUT_QUEUE_FULL } from '../../src/session/terminal-io'
import { routeInput } from '../../src/terminal/input'
import { consoleTarget } from '../../src/ui/console'
import { createShellHost } from '../../src/ui/page-host'
import { SessionStart } from '../../src/ui/session-start'
import type { ConsoleModeModel } from '../../src/ui/shell/parts'
import {
  createStubSession,
  desktopPage,
  openControlledFakeTerminal,
  openFakeTerminal,
  prepareControlledFakeTerminal,
  setFakeTerminalOpener,
} from './fixtures/desktop'
import { followingPage } from './fixtures/console-page'
import { changed, encode, follower, geometry, reply } from './fixtures/terminal-view'
import { FakeEvent, type FakeElement } from './wm/fake-dom'

await mock.module('../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))
afterEach(() => setFakeTerminalOpener())

const settle = () => Bun.sleep(0)
const asElement = (element: HTMLElement) => element as unknown as FakeElement

function start(
  session: Session,
  { gate, pageKeys }: { gate?: Promise<void>; pageKeys?: boolean } = {},
) {
  const { roots, slots, type } = desktopPage()
  const host = createShellHost({ roots, target: consoleTarget, pageKeys })
  const views: { mount: HTMLElement; route: ReturnType<typeof routeInput>; disposed: boolean }[] =
    []
  const open = SessionStart.prototype.open
  using startup = spyOn(SessionStart.prototype, 'open')
  startup.mockImplementation(function (this: SessionStart) {
    return open.call(this, async () => session)
  })
  setFakeTerminalOpener(async (mount, port) => {
    expect(port.rendererMode).toBe('canvas2d-fill-text')
    if (gate) await gate
    const view = await openFakeTerminal(mount, port)
    const state = { mount, route: routeInput(port, view.inputEnabled), disposed: false }
    views.push(state)
    const output: string[] = []
    const close = view.dispose.bind(view)
    return Object.assign(view, {
      async write(bytes?: Uint8Array) {
        output.push(new TextDecoder().decode(bytes))
        state.route({ origin: 'reply', bytes: reply })
      },
      visibleLines: () => output,
      dispose() {
        state.disposed = true
        close()
      },
    })
  })
  const models: ConsoleModeModel[] = []
  const attach = () =>
    host.attach(slots, {
      ...consoleTarget.defaults,
      consoleMode: () => ({
        update: (model) => models.push(model),
        dispose() {},
      }),
    })
  const presentation = attach()
  return { host, slots, views, type, roots, attach, presentation, models, started: host.start() }
}

function local() {
  const session = createStubSession({ phase: Phase.Booting })
  const ready = Promise.withResolvers<ShellReadiness>()
  const shell = { readiness: ShellReadiness.Starting as ShellReadiness, ready: ready.promise }
  const power = mock(async () => {})
  const writes: string[] = []
  const replies: Uint8Array[] = []
  Object.assign(session, {
    console: shell,
    attached: true,
    writeInput: async (bytes: Uint8Array) => {
      writes.push(new TextDecoder().decode(bytes))
    },
    writeReply: async (bytes: Uint8Array) => {
      replies.push(bytes)
    },
    requestPowerAction: power,
    close: async () => {
      Object.assign(session, { state: { phase: Phase.Closed } })
    },
  })
  const change = (phase: Phase, bootId?: number) => {
    Object.assign(session, { state: { phase, bootId } })
    session.onChange!(session.state)
  }
  return {
    session,
    writes,
    replies,
    change,
    power,
    async prompt() {
      shell.readiness = ShellReadiness.Ready
      ready.resolve(shell.readiness)
      await ready.promise
    },
  }
}

test('Console announces startup in the status slot and draws only session bytes', async () => {
  const { session, change, writes } = local()
  const gate = Promise.withResolvers<void>()
  const page = start(session, { gate: gate.promise })
  const { status } = page.slots
  try {
    expect(status.textContent).toBe('Opening terminal…')
    expect(status.hasAttribute('data-booting')).toBe(true)
    expect(page.host.visibleLines()).toBeEmpty()
    page.type('pwd')
    gate.resolve()
    await page.started
    expect(status.textContent).toBe('Booting')
    expect(status.hasAttribute('data-booting')).toBe(true)
    expect(writes).toBeEmpty()
    expect(page.host.visibleLines()).toBeEmpty()
    change(Phase.Ready, 1)
    expect(writes).toEqual(['pwd'])
    expect(status.hasAttribute('data-booting')).toBe(false)
    await session.output!.write(encode('/home/user'))
    expect(page.host.visibleLines()).toEqual(['/home/user'])
  } finally {
    gate.resolve()
    await page.host.shutdown()
  }
})

test('the Console keeps IME, paste and accepted input in order across a detached handoff', async () => {
  const { session, writes, replies, change, prompt, power } = local()
  const gate = Promise.withResolvers<void>()
  const page = start(session, { gate: gate.promise })
  try {
    const field = asElement(page.roots.terminal).querySelector('textarea')!
    page.type('echo ')
    field.dispatchEvent(new FakeEvent('compositionstart'))
    field.value = '日本'
    field.dispatchEvent(new FakeEvent('compositionend'))
    field.dispatchEvent(
      Object.assign(new FakeEvent('paste'), { clipboardData: { getData: () => ' | cat' } }),
    )
    page.presentation.dispose()
    gate.resolve()
    await page.started
    expect(field.isConnected).toBe(false)
    expect(writes).toBeEmpty()
    const view = page.views[0]!
    view.route({ origin: 'input', bytes: encode('discard') })
    await session.output!.write(encode('query'))
    expect(replies).toEqual([reply])
    change(Phase.Ready, 1)
    change(Phase.Ready, 1)
    expect(writes).toEqual(['echo ', '日本', ' | cat'])
    page.attach()
    expect(page.models.at(-1)?.readiness).toBe(ShellReadiness.Starting)
    page.type('more')
    await prompt()
    expect(page.models.at(-1)?.readiness).toBe(ShellReadiness.Ready)
    session.onPrimaryExited!()
    expect(page.models.at(-1)?.readiness).toBe(ShellReadiness.Ended)
    expect(power).toHaveBeenCalledWith(HaltReason.PowerOff, undefined, undefined)
    view.route({ origin: 'input', bytes: encode('late') })
    expect(writes).toEqual(['echo ', '日本', ' | cat', 'more'])
  } finally {
    gate.resolve()
    await page.host.shutdown()
  }
  expect(page.views).toHaveLength(1)
  expect(page.views[0]?.disposed).toBe(true)
})

test('a failed start discards its command and a retry keeps one view and one input queue', async () => {
  const { session, writes, change } = local()
  const page = start(session)
  try {
    await page.started
    page.type('stale')
    change(Phase.Failed)
    change(Phase.Booting)
    page.type('cancel')
    page.type('\x03kept')
    page.type('x'.repeat(INPUT_CAPACITY))
    await settle()
    const message = asElement(page.roots.main).findFirst(
      (el) => el.className === 'wos-confirm-title',
    )
    expect(message?.textContent).toBe(INPUT_QUEUE_FULL)
    change(Phase.Ready, 2)
    expect(writes).toEqual(['\x03kept'])
    expect(page.views).toHaveLength(1)
  } finally {
    await page.host.shutdown()
  }
})

function cycleFrom(field: FakeElement, code: string) {
  const key = new FakeEvent('keydown', {
    altKey: true,
    shiftKey: true,
    code,
    key: code.slice(-1),
  })
  field.dispatchEvent(key)
  field.dispatchEvent(new FakeEvent('keyup', { code }))
  return key.defaultPrevented
}

test.each([true, false])(
  'Console can leave an unreplayed grant only with page keys enabled (%s)',
  async (pageKeys) => {
    const { session, presence, view, opened } = await follower()
    const page = start(session, { pageKeys })
    const { body } = asElement(page.roots.main).ownerDocument
    const outside = body.ownerDocument.createElement('input')
    body.append(outside)
    const first = view.terminal('a')
    const pending = view.terminal('b')
    try {
      await page.started
      view.publish({ console: null, extras: [first.id, pending.id] })
      view.grant(first, pending)
      presence.follow()
      await opened
      first.push(encode('ready'))
      await settle()
      const field = asElement(page.views[1]!.mount).querySelector('textarea')!
      expect(body.ownerDocument.activeElement).toBe(field)
      expect(cycleFrom(field, 'KeyL')).toBe(true)
      expect(page.models.at(-1)?.readiness).toBe(ShellReadiness.Starting)
      expect(page.views[2]!.mount.inert).toBe(true)
      outside.focus()
      expect(cycleFrom(outside, 'KeyH')).toBe(false)
      expect(body.ownerDocument.activeElement).toBe(outside)
      body.focus()
      expect(cycleFrom(body, 'KeyH')).toBe(pageKeys)
      if (!pageKeys) {
        expect(page.models.at(-1)?.readiness).toBe(ShellReadiness.Starting)
        return
      }
      expect(page.host.visibleLines()).toEqual(['ready'])
      expect(body.ownerDocument.activeElement).toBe(field)
      expect(page.models.at(-1)?.readiness).toBe(ShellReadiness.Ready)
      field.value = 'typed'
      field.dispatchEvent(new FakeEvent('input'))
      await settle()
      expect(first.writes).toEqual([encode('typed')])
      expect(pending.writes).toBeEmpty()
    } finally {
      await page.host.shutdown()
    }
  },
)

test('a recovery prompt can still claim the unoccupied page after Console mounts', async () => {
  const { session, change } = local()
  const page = start(session, { pageKeys: true })
  const { body } = asElement(page.roots.main).ownerDocument
  using retry = spyOn(session, 'open')
  try {
    await page.started
    for (const key of [
      { key: 'r', code: 'KeyR' },
      { key: 'Enter', code: 'Enter' },
    ]) {
      change(Phase.Failed)
      body.focus()
      expect(body.dispatchEvent(new FakeEvent('keydown', key))).toBe(false)
      body.dispatchEvent(new FakeEvent('keyup', key))
      expect(body.dispatchEvent(new FakeEvent('keydown', key))).toBe(true)
    }
    expect(retry).toHaveBeenCalledTimes(2)
  } finally {
    await page.host.shutdown()
  }
})

test('a Console follower cycles only grants, preserves hidden output and replaces revoked views', async () => {
  const { session, presence, view: remote, opened } = await follower()
  const page = start(session)
  const { views, host, slots, roots } = page
  const send = (index: number) => views[index]!.route({ origin: 'input', bytes: encode('key') })
  const cycle = (index: number, code: string) =>
    cycleFrom(asElement(views[index]!.mount).querySelector('textarea')!, code)
  const one = remote.terminal('one')
  const two = remote.terminal('two')
  const unrelated = remote.terminal('unrelated')
  try {
    await page.started
    page.type('discard')
    remote.publish({ console: null, extras: ['one', 'two'] })
    remote.grant(two, one, unrelated)
    presence.follow()
    await opened
    await settle()
    expect(views).toHaveLength(3)
    expect(roots.terminal.inert).toBe(true)
    expect(unrelated.output.locked).toBe(false)
    const first = views[1]!.mount
    const second = views[2]!.mount
    send(1)
    one.push(encode('one'))
    two.push(encode('two'))
    await settle()
    expect(host.visibleLines()).toEqual(['one'])
    expect(first.inert).toBe(false)
    expect(second.inert).toBe(true)
    expect(second.style.visibility).toBe('hidden')
    expect(cycle(1, 'KeyL')).toBe(true)
    expect(host.visibleLines()).toEqual(['two'])
    send(1)
    send(2)
    one.push(encode('new'))
    await settle()
    expect(one.writes).toBeEmpty()
    expect(two.writes).toEqual([encode('key')])
    expect(cycle(2, 'KeyH')).toBe(true)
    expect(host.visibleLines()).toEqual(['one', 'new'])
    remote.publish({ console: null, extras: ['two', 'one'] })
    await settle()
    expect(host.visibleLines()).toEqual(['one', 'new'])
    page.presentation.dispose()
    host.attach(slots, consoleTarget.defaults)
    const next = asElement(slots.touchKeys).findFirst((el) => el.textContent === 'Next terminal')!
    next.click()
    expect(host.visibleLines()).toEqual(['two'])
    remote.regrant(one)
    send(2)
    await settle()
    expect(two.writes).toEqual([encode('key')])
    expect(views[2]!.disposed).toBe(true)
    expect(next.hidden).toBe(true)
    expect(host.visibleLines()).toEqual(['one', 'new'])
    expect(cycle(1, 'KeyL')).toBe(false)
    send(1)
    await settle()
    expect(one.writes).toEqual([encode('key')])
    expect(page.models.at(-1)).toMatchObject({ following: true, consoleAvailable: false })
  } finally {
    await host.shutdown()
  }
  expect(views.every(({ disposed }) => disposed)).toBe(true)
})

test('only explicit Console switches take focus from an editor, even when replay is pending', async () => {
  await using page = await followingPage()
  const { primary, extra, primaryGrant, view } = page
  const doc = primary.ownerDocument
  const editor = doc.createElement('input')
  const next = doc.createElement('button')
  page.attach(({ slot, bind }) => {
    slot.append(editor as unknown as HTMLElement, next as unknown as HTMLElement)
    bind.nextTerminal(next as unknown as HTMLButtonElement)
    return { update() {}, dispose() {} }
  })
  editor.focus()
  editor.value = 'keep this note'
  await page.start()
  primaryGrant.push()
  await page.session.console.ready
  expect(doc.activeElement).toBe(editor)
  next.dispatchEvent(new FakeEvent('mousedown'))
  next.click()
  extra.push()
  await settle()
  const second = primary.parentElement!.children.find((node) => node !== primary)!
  expect(doc.activeElement).toBe(second.querySelector('textarea'))
  editor.focus()
  const previous = new FakeEvent('keydown', {
    altKey: true,
    shiftKey: true,
    key: 'H',
    code: 'KeyH',
  })
  editor.dispatchEvent(previous)
  expect(previous.defaultPrevented).toBe(true)
  expect(doc.activeElement).toBe(primary.querySelector('textarea'))
  editor.focus()
  next.click()
  expect(doc.activeElement).toBe(second.querySelector('textarea'))
  editor.focus()
  view.grant(primaryGrant)
  await settle()
  expect(doc.activeElement).toBe(editor)
  expect(editor.value).toBe('keep this note')
})

test('a delayed Console view cannot claim a replacement grant with the same ID', async () => {
  await using page = await followingPage()
  const { extra, primaryGrant, view } = page
  const opened = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const dispose = mock(() => {})
  setFakeTerminalOpener(async (mount, port) => {
    const terminal = await openFakeTerminal(mount, port)
    if (mount === page.roots.terminal) return terminal
    opened.resolve()
    await finish.promise
    const close = terminal.dispose.bind(terminal)
    return Object.assign(terminal, {
      dispose() {
        dispose()
        close()
      },
    })
  })
  page.attach()
  try {
    await page.start()
    await opened.promise
    setFakeTerminalOpener()
    const replacement = view.terminal(extra.id)
    view.regrant(primaryGrant, replacement)
    await settle()
    expect(replacement.output.locked).toBe(true)
    expect(extra.output.locked).toBe(false)
    finish.resolve()
    await settle()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(page.roots.console.children).toHaveLength(2)
    replacement.push()
    await settle()
    page.row.findFirst((el) => el.textContent === 'Next terminal')!.click()
    const field = page.primary.ownerDocument.activeElement!
    field.value = 'replacement'
    field.dispatchEvent(new FakeEvent('input'))
    await settle()
    expect(extra.writes).toBeEmpty()
    expect(replacement.writes).toEqual([encode('replacement')])
  } finally {
    finish.resolve()
  }
})

test('a held touch cannot arm Ctrl on a new parser in the same console mount', async () => {
  await using page = await followingPage()
  const { session, primaryGrant, primary, row } = page
  page.attach()
  await page.start()
  primary.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
  primaryGrant.push()
  await session.console.ready
  const ctrl = row.findFirst((button) => button.textContent === 'Ctrl')!
  const button = ctrl as unknown as HTMLButtonElement
  const pointer = { pointerType: 'touch', pointerId: 3 }
  expect(ctrl.dispatchEvent(new FakeEvent('pointerdown', pointer))).toBe(false)
  const restarting = changed(session, () => session.console.readiness === ShellReadiness.Starting)
  const position = { ...geometry, at: 512, generation: 4, bytes: new Uint8Array() }
  primaryGrant.frame({ ...position, isCut: true, isCurrent: false })
  await restarting
  expect(primary.inert).toBe(true)
  const ready = changed(session, () => session.console.readiness === ShellReadiness.Ready)
  primaryGrant.frame({ ...position, generation: 5, rows: 32, isCut: false, isCurrent: true })
  await ready
  expect(primary.inert).toBe(false)
  ctrl.dispatchEvent(new FakeEvent('pointerup', pointer))
  ctrl.dispatchEvent(new FakeEvent('click', { ...pointer, detail: 1 }))
  expect(button.ariaPressed).toBe('false')
  ctrl.click()
  expect(button.ariaPressed).toBe('true')
  expect(primaryGrant.writes).toBeEmpty()
  expect(primaryGrant.closes).toBe(0)
})
