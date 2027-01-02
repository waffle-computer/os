import { expect, spyOn, test } from 'bun:test'
import { LifecycleEvent } from '../../../src/session/host-control'
import { LINE_EDITOR_READS } from '../../../src/session/shell-startup'
import { WasiErrno } from '../../../src/session/terminal-io'
import { FieldEvent } from '../../../src/terminal/typing'
import { NOTICE } from '../../../src/ui/recovery'
import { WmCommandKind } from '../../../src/wm'
import type { MockBootedTerminalHandle, MockLocalClient } from '../fixture'
import { encode } from '../fixtures/terminal-view'
import { FakeElement, FakeEvent } from '../wm/fake-dom'
import { desktop } from './live-harness'

type Desktop = ReturnType<typeof desktop>

function address({ slavePath: tty, generation }: MockBootedTerminalHandle) {
  return { tty, generation }
}

function start(init: MockLocalClient, tty: MockBootedTerminalHandle, pid: number) {
  init.send(JSON.stringify({ ...address(tty), event: LifecycleEvent.TtyStarted, pid }) + '\n')
  tty.pushOutput(encode(LINE_EDITOR_READS))
}

async function open(h: Desktop, init: MockLocalClient) {
  const { services, wm, pending } = h.views[0]!
  await services.newTerminal()
  await Promise.all(pending)
  const tty = h.app.boots[0]!.extraHandles.at(-1)!
  expect(JSON.parse((await init.readLine())!)).toEqual({
    ...address(tty),
    event: LifecycleEvent.OpenTty,
  })
  return { id: wm.engine.focusedId!, tty }
}

function typeInput(h: Desktop, id: string, text: string) {
  const field: unknown = h.views[0]!.wm.views.mountOf(id)?.querySelector('textarea')
  if (!(field instanceof FakeElement)) throw new Error('Missing terminal input for ' + id)
  expect(h.page.status.ownerDocument.activeElement).toBe(field)
  field.value = text
  expect(field.dispatchEvent(new FakeEvent(FieldEvent.Input))).toBe(true)
}

async function send(h: Desktop, id: string, tty: MockBootedTerminalHandle, text: string) {
  const sent = Promise.withResolvers<void>()
  const write = tty.terminal.write.bind(tty.terminal)
  using input = spyOn(tty.terminal, 'write').mockImplementation((bytes) => {
    const count = write(bytes)
    sent.resolve()
    return count
  })
  typeInput(h, id, text)
  await sent.promise
  expect(input.mock.calls).toEqual([[encode(text)]])
}

function removed(h: Desktop, id: string) {
  const { wm, signal } = h.views[0]!
  const { promise, resolve } = Promise.withResolvers<void>()
  wm.views.onMountChange((changed) => {
    if (changed === id && !wm.views.mountOf(id)) resolve()
  }, signal)
  return promise
}

// Exercise the page's response to init's errno independently of how the guest ran out of memory.
test('init refusing a shell with ENOMEM retires only its window and waits for an explicit retry', async () => {
  const h = desktop()
  try {
    await h.start()
    const { wm, spaces } = h.views[0]!
    const { extraHandles } = h.app.boots[0]!
    const firstId = wm.engine.focusedId!
    const first = extraHandles[0]!
    const init = h.app.hostHub!.connect({ pid: 1, generation: 1 })
    init.send('{"role":"init-lifecycle"}\n')
    expect(JSON.parse((await init.readLine())!)).toMatchObject({ console: address(first) })
    start(init, first, 7)
    await h.app.session.firstShell!.ready
    const other = await open(h, init)
    start(init, other.tty, 8)
    const before = wm.engine.windowIds.toSorted()
    const refused = await open(h, init)
    const title = wm.engine.get(refused.id)!.title
    typeInput(h, refused.id, 'discard me')
    const failure = {
      ...address(refused.tty),
      event: LifecycleEvent.TtyFailed,
      error: 'fork failed',
      errno: WasiErrno.ENOMEM,
    }
    const withdrawn = removed(h, refused.id)
    init.send(JSON.stringify(failure) + '\n')
    await withdrawn
    expect(h.page.banner()).toBe(NOTICE)
    const notice = h.page.status.ownerDocument.getElementsByClassName('wos-confirm-title')[0]!
    expect(notice.isInvisible).toBe(false)
    expect(notice.textContent).toContain('Close a terminal, app or running program and try again.')
    expect(wm.engine.windowIds.toSorted()).toEqual(before)
    expect(wm.engine.get(refused.id)).toBeUndefined()
    expect(refused.tty.drained).toBe(true)
    expect(refused.tty.writes).toEqual([])
    await send(h, other.id, other.tty, 'still running')

    h.page.button()!.click()
    expect(h.page.banner()).toBeUndefined()
    spaces.run({ kind: WmCommandKind.Focus, id: firstId })
    const exit = { ...address(other.tty), event: LifecycleEvent.TtyExited, pid: 8, status: 0 }
    const closed = removed(h, other.id)
    init.send(JSON.stringify(exit) + '\n')
    await closed
    await send(h, firstId, first, 'after exit')
    expect(first.writes).toEqual([encode('early input'), encode('after exit')])
    expect(wm.engine.windowIds).toEqual([firstId])
    expect(extraHandles).toHaveLength(3)
    const retry = await open(h, init)
    expect(retry.id).not.toBe(refused.id)
    expect(wm.engine.get(retry.id)!.title).toBe(title)
    start(init, retry.tty, 9)
    await send(h, retry.id, retry.tty, 'retry')
    expect(retry.tty.writes).toEqual([encode('retry')])
    expect(extraHandles).toHaveLength(4)
    expect(h.failure).not.toHaveBeenCalled()
  } finally {
    await h.shutdown()
  }
})
