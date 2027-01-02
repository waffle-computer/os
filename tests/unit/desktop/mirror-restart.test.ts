import { expect, mock, spyOn, test } from 'bun:test'
import { ShellReadiness } from '../../../src/session/shell-startup'
import { SessionStart } from '../../../src/ui/session-start'
import { joining } from '../fixture'
import { fakePrepared, setFakeTerminalPreparer } from '../fixtures/desktop'
import { encode, geometry, View } from '../fixtures/terminal-view'
import { nextMacrotask } from '../ui/desktop-test-helpers'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import { desktop } from './live-harness'

test('a cancelled first shell releases its reservation and the next boot gets a fresh parser', async () => {
  const h = desktop()
  const { terminals } = h.context()
  const dispose = mock(() => {})
  const make = mock(async (mount: HTMLElement) => fakePrepared(mount, dispose))
  setFakeTerminalPreparer(make)
  try {
    await terminals.prepare()
    const first = new AbortController()
    const parser = await terminals.prepareFirstShell(first.signal)
    expect(make).toHaveBeenCalledTimes(1)
    expect((await make.mock.results[0]!.value) === parser).toBe(true)
    first.abort()
    expect(make.mock.calls[0]![0].isConnected).toBe(false)
    expect(dispose).toHaveBeenCalledTimes(1)
    const next = new AbortController()
    expect(await terminals.prepareFirstShell(next.signal)).not.toBe(parser)
    expect(make).toHaveBeenCalledTimes(2)
    next.abort()
    expect(dispose).toHaveBeenCalledTimes(2)
  } finally {
    setFakeTerminalPreparer()
    await h.shutdown()
  }
})

async function mirrored(h: ReturnType<typeof desktop>) {
  const { presence, opened } = await joining(h.app)
  const view = new View()
  presence.view = view
  const remote = view.terminal('shared')
  view.publish({ console: null, extras: [remote.id] })
  view.grant(remote)
  const open = SessionStart.prototype.open
  using start = spyOn(SessionStart.prototype, 'open')
  start.mockImplementation(function (this: SessionStart) {
    return open.call(this, async () => h.app.session)
  })
  await h.host.start()
  presence.follow()
  await opened
  remote.push()
  await h.view.mounted
  await nextMacrotask()
  return remote
}

test('a gap keeps the selected grant but retires held keys until the final empty resize is applied', async () => {
  const h = desktop()
  const held = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  try {
    const remote = await mirrored(h)
    const { main, wm, terminals } = h.context()
    const id = wm.engine.focusedId!
    const offer = h.app.session.mirrors!.extras[0]
    const target = () => terminals.keyTarget(id)
    const view = terminals.visible(id)!
    const original = view.grant!
    const mount = view.mount
    const keys = view.keys
    const pointer = { pointerId: 1, pointerType: 'touch' }
    ;(main as unknown as FakeElement).dispatchEvent(new FakeEvent('pointerdown', pointer))
    const row = h.page.slots.touchKeys as unknown as FakeElement
    const ctrl = row.findFirst((node) => node.textContent === 'Ctrl')!
    ctrl.click()
    expect(keys.controlArmed).toBe(true)
    ctrl.dispatchEvent(new FakeEvent('pointerdown', pointer))
    ctrl.dispatchEvent(new FakeEvent('pointerup', pointer))

    const apply = view.frame
    using frames = spyOn(view, 'frame')
    frames.mockImplementation(async (frame, signal) => {
      if (frame.isCurrent) {
        held.resolve()
        await finish.promise
      }
      await apply(frame, signal)
    })
    const position = { ...geometry, at: 123, bytes: encode('') }
    remote.frame({ ...position, isCut: true, isCurrent: false, generation: 3 })
    remote.frame({ ...position, isCut: false, isCurrent: true, generation: 4, cols: 120 })
    await held.promise
    expect(original.aborted).toBe(true)
    expect(keys.controlArmed).toBe(false)
    expect(terminals.shell).toBe(ShellReadiness.Starting)
    expect(target()).toBeUndefined()
    expect(terminals.transfers.available(id, mount)).toBe(false)
    finish.resolve()
    await nextMacrotask()
    expect(h.app.session.mirrors!.extras[0]).toBe(offer)
    expect(terminals.shell).toBe(ShellReadiness.Ready)
    expect(target()?.mount === mount).toBe(true)
    expect(target()?.grant).not.toBe(original)
    expect(target()?.keys === keys).toBe(false)
    expect(view.geometry().columns).toBe(120)
    expect(terminals.transfers.available(id, mount)).toBe(true)
    ctrl.dispatchEvent(new FakeEvent('click', { ...pointer, detail: 1 }))
    expect(view.keys.controlArmed).toBe(false)
    ctrl.click()
    expect(view.keys.controlArmed).toBe(true)
    expect(remote.writes).toBeEmpty()
  } finally {
    finish.resolve()
    await h.shutdown()
  }
})
