import { afterEach, describe, expect, test } from 'bun:test'
import { WorkerInType, WorkerOutType } from '../../../src/compositor'
import { SelectionPipeBridge } from '../../../src/compositor/clipboard/selection-pipes'
import type { LocalListenerClient } from '../../../src/compositor/local-port'
import { KeyForwardResult } from '../../../src/wm'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import { keyEvent, System } from '../wm/keyboards'
import {
  createHostHarness,
  installHostGlobals,
  mapToplevel,
  WINDOW_ID,
  type HostHarness,
  type HostHarnessOptions,
} from './host-harness'

const paste = () => keyEvent(System.Linux, 'KeyV', 'v', { ctrl: true }) as KeyboardEvent
const deny = () => Promise.reject(new DOMException('No gesture', 'NotAllowedError'))

describe('the same host across presentations', () => {
  let h: HostHarness
  afterEach(() => h.dispose())
  installHostGlobals()

  async function open(options: HostHarnessOptions = {}) {
    h = createHostHarness({}, { platform: System.Linux, ...options })
    await mapToplevel(h)
    h.posted.length = 0
    h.host.handleWindowFocusChanged(WINDOW_ID)
    return h.mounts.get(WINDOW_ID) as unknown as FakeElement
  }

  function textField(focusGen = 1) {
    h.deliver({
      type: WorkerOutType.TextInputState,
      event: {
        connectionGen: 1,
        surfaceId: 10,
        enabled: true,
        cursorRect: { x: 0, y: 0, width: 1, height: 18 },
      },
      surfaceIncarnation: 1,
      focusGen,
    })
  }

  function readReply(text: string) {
    const request = h.posted.findLast(({ type }) => type === WorkerInType.ReadSelection)
    if (request?.type !== WorkerInType.ReadSelection) throw new Error('No selection read')
    h.deliver({
      type: WorkerOutType.SelectionReadResult,
      requestId: request.requestId,
      ok: true,
      text,
    })
  }

  function swap() {
    h.host.setInputEnabled(false)
    h.host.setInputEnabled(true)
  }

  test('serves a window at detached startup without stealing focus or accepting input', async () => {
    const control = document.createElement('textarea')
    control.focus()
    const root = await open({ inputEnabled: false })
    textField()
    h.host.restoreWindowDomFocus(WINDOW_ID)
    expect(document.activeElement).toBe(control)
    expect(h.host.awaitsTextField(WINDOW_ID)).toBe(false)
    expect(h.host.focusedWindowId).toBe(WINDOW_ID)
    expect(h.host.surfaceCount).toBe(1)
    root.focus()
    expect(h.host.acceptsInput(document.activeElement)).toBe(false)
    const pasteEvent = Object.assign(new FakeEvent('paste'), {
      clipboardData: { getData: () => 'hello' },
    })
    root.dispatchEvent(pasteEvent)
    root.dispatchEvent(new FakeEvent('copy'))
    root.dispatchEvent(new FakeEvent('pointerdown'))
    root.dispatchEvent(new FakeEvent('wheel', { deltaY: 2 }))
    expect(h.host.handleKeyDown(paste())).toBe(KeyForwardResult.Ignored)
    expect(h.host.handleKeyUp(paste())).toBe(false)
    h.host.importHostClipboardText('hello')
    expect((await h.host.readActiveSelectionText()).ok).toBe(false)
    expect((await h.host.exportSelectionToHostClipboard()).ok).toBe(false)
    expect(h.posted).toEqual([])

    control.focus()
    h.host.setInputEnabled(true)
    expect(document.activeElement).toBe(control)
    expect(h.posted.map(({ type }) => type)).toEqual([
      WorkerInType.InputEnabled,
      WorkerInType.KeyboardEnter,
    ])
    // A pre-enter state reply cannot revive enablement on a fresh keyboard focus generation.
    expect(h.host.imeActive).toBe(false)
    textField(1)
    h.host.restoreWindowDomFocus(WINDOW_ID)
    expect(h.host.imeActive).toBe(true)
    const ime = document.activeElement as unknown as FakeElement
    ime.dispatchEvent(pasteEvent)
    expect(h.posted.at(-1)).toEqual({ type: WorkerInType.SetHostSelection, text: 'hello' })
  })

  test('cancels preedit and suppresses delayed composition events on the retained textarea', async () => {
    await open()
    textField()
    const ime = document.activeElement as unknown as FakeElement
    const send = (type: string, data: string) =>
      ime.dispatchEvent(Object.assign(new FakeEvent(type), { data }))
    send('compositionstart', '')
    send('compositionupdate', 'に')
    h.host.setInputEnabled(false)
    expect(ime).not.toBe(document.activeElement as unknown as FakeElement)
    send('compositionstart', '')
    send('compositionupdate', 'の')
    send('input', 'ん')
    textField()
    h.host.setInputEnabled(true)
    h.host.restoreWindowDomFocus(WINDOW_ID)
    expect(ime).toBe(document.activeElement as unknown as FakeElement)
    send('compositionupdate', 'にほ')
    send('compositionend', '日本')
    send('compositionstart', '')
    send('compositionend', '今')
    const edits = h.posted.flatMap((msg) =>
      msg.type === WorkerInType.TextInputCommit ? [msg.commit] : [],
    )
    expect(edits.map(({ preeditText, commitText }) => [preeditText, commitText])).toEqual([
      ['に', null],
      ['', null],
      [null, '今'],
    ])
  })

  test('a lock request still crossing from the old view cannot lock the new one', async () => {
    const root = await open()
    let requests = 0
    Object.assign(root.children[0]!, { requestPointerLock: () => requests++ })
    const request = (token: number) =>
      h.deliver({
        type: WorkerOutType.PointerLockRequest,
        connectionGen: 1,
        surfaceId: 10,
        surfaceIncarnation: 1,
        token,
      })
    h.host.setInputEnabled(false)
    request(1)
    h.host.setInputEnabled(true)
    swap()
    h.deliver({ type: WorkerOutType.InputResumed })
    request(2)
    expect(requests).toBe(0)
    h.deliver({ type: WorkerOutType.InputResumed })
    request(3)
    expect(requests).toBe(1)
  })

  test('withdraws a paste key that never reached the worker', async () => {
    await open()
    h.posted.length = 0
    expect(h.host.handleKeyDown(paste())).toBe(KeyForwardResult.KeepDefault)
    swap()
    expect(h.host.handleKeyUp(paste())).toBe(false)
    await h.flush()
    expect(h.posted.map(({ type }) => type)).toEqual([
      WorkerInType.InputEnabled,
      WorkerInType.InputEnabled,
    ])
  })

  test('withdraws consent and ignores a late selection, including one already read', async () => {
    const pending: boolean[] = []
    await open({ onClipboardPending: (value) => pending.push(value) })
    const denied = h.host.exportSelectionToHostClipboard(deny)
    readReply('first')
    expect((await denied).denied).toBe(true)
    const writes: string[] = []
    const write = async (value: string) => {
      writes.push(value)
    }
    const alreadyRead = h.host.exportSelectionToHostClipboard(write)
    readReply('second')
    const late = h.host.exportSelectionToHostClipboard(write)
    swap()
    readReply('third')
    expect((await alreadyRead).ok).toBe(false)
    expect((await late).ok).toBe(false)
    expect((await h.host.confirmPendingClipboardExport(write)).ok).toBe(false)
    expect(pending).toEqual([true, false])
    expect(writes).toEqual([])
    const fresh = h.host.exportSelectionToHostClipboard(write)
    readReply('fresh')
    expect((await fresh).ok).toBe(true)
    expect(writes).toEqual(['fresh'])
  })

  test('declining a pending copy leaves an independent selection read alone', async () => {
    await open()
    const copy = h.host.exportSelectionToHostClipboard(deny)
    readReply('declined')
    expect(await copy).toMatchObject({ denied: true })
    expect(await h.host.confirmPendingClipboardExport(deny)).toMatchObject({ denied: true })
    const selection = h.host.readActiveSelectionText()
    h.host.discardPendingClipboardExport()
    expect(h.host.hasPendingClipboardExport).toBe(false)
    readReply('other selection')
    expect(await selection).toMatchObject({ ok: true, text: 'other selection' })
    const writes: string[] = []
    const result = await h.host.confirmPendingClipboardExport(
      async (text) => void writes.push(text),
    )
    expect(result.ok).toBe(false)
    expect(writes).toEqual([])
  })

  test('a denied browser write cannot ask the next presentation for consent', async () => {
    const status: string[] = []
    await open({ onClipboardStatus: (message) => status.push(message) })
    const write = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const result = h.host.exportSelectionToHostClipboard(() => {
      started.resolve()
      return write.promise
    })
    readReply('old')
    await started.promise
    swap()
    write.reject(new DOMException('No gesture', 'NotAllowedError'))
    expect((await result).ok).toBe(false)
    expect(status).toEqual([])
    expect(h.host.hasPendingClipboardExport).toBe(false)
  })
})

test('both ends of a pipe made after cancellation are released without asking the client for data', async () => {
  const bridge = new SelectionPipeBridge()
  const released: string[] = []
  const sent: string[] = []
  const listener = {
    createPipe: async () => ({ read: 'read', write: 'write' }),
    releaseTransfer: async (id: string) => released.push(id),
  } as unknown as LocalListenerClient
  const reading = bridge.readSelectionFromPipe(listener, (id) => sent.push(id))
  bridge.cancelAll(listener)
  expect((await reading).ok).toBe(false)
  expect(sent).toEqual([])
  expect(released).toHaveLength(2)
  expect(released).toEqual(expect.arrayContaining(['read', 'write']))
})
