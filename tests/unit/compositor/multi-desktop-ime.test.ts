import { afterEach, describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WorkerInType,
  WorkerOutType,
  ZwpTextInputManagerV3Request,
  ZwpTextInputV3Event,
  ZwpTextInputV3Request,
} from '../../../src/compositor'
import { KeyForwardResult } from '../../../src/wm'
import { bindWaylandGlobal, encodeWaylandReq } from '../../wayland-helpers'
import { FakeDocument, FakeEvent, type FakeElement } from '../wm/fake-dom'
import { keyEvent, System } from '../wm/keyboards'
import {
  commitOf,
  createHostHarness,
  installHostGlobals,
  makeRegistration,
  makeShmCommit,
  mapToplevel,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'
import { installPage, layer } from './page-harness'
import { eventsOf } from './popup-client'
import { draw, getKeyboard, Id, WIDE } from './worker-client'

const FIELD_CLASS = 'wos-ime-input'

function imeFieldsIn(doc: FakeDocument): FakeElement[] {
  return doc.getElementsByClassName(FIELD_CLASS)
}

function sendIme(field: FakeElement, type: string, data: string, inputType = 'insertText'): void {
  field.dispatchEvent(Object.assign(new FakeEvent(type), { data, inputType }))
}

function deliverState(
  h: HostHarness,
  {
    connectionGen = 1,
    surfaceId = 10,
    surfaceIncarnation = surfaceId === null ? null : 1,
    focusGen = 1,
    enabled = true,
    cursorRect = { x: 10, y: 20, width: 1, height: 18 },
  }: {
    connectionGen?: number
    surfaceId?: number | null
    surfaceIncarnation?: number | null
    focusGen?: number
    enabled?: boolean
    cursorRect?: { x: number; y: number; width: number; height: number }
  } = {},
): void {
  h.deliver({
    type: WorkerOutType.TextInputState,
    event: { connectionGen, surfaceId, enabled, cursorRect },
    surfaceIncarnation,
    focusGen,
  })
}

function adoptHostInto(doc: FakeDocument, hostEl: FakeElement, left: number, top: number): void {
  doc.adoptNode(hostEl)
  hostEl.getBoundingClientRect = () => ({ left, top, width: 320, height: 240 })
  doc.body.append(hostEl)
}

async function openSecondToplevel(h: HostHarness): Promise<FakeElement> {
  h.deliver({
    type: WorkerOutType.ToplevelRegistered,
    registration: makeRegistration({
      connectionGen: 1,
      surfaceId: 11,
      surfaceIncarnation: 2,
      toplevelId: 21,
      toplevelIncarnation: 2,
    }),
  })
  h.deliver(
    commitOf(makeShmCommit(320, 240, { connectionGen: 1, surfaceId: 11, surfaceIncarnation: 2 })),
  )
  await h.flush()
  return h.mounts.get('wl-2') as unknown as FakeElement
}

describe('per-document IME bridge and focus generation validation', () => {
  let h: HostHarness
  afterEach(() => h.dispose())
  installHostGlobals()

  async function openWithSecondary() {
    h = createHostHarness({}, { platform: System.Linux })
    await mapToplevel(h)
    return {
      mainDoc: document as unknown as FakeDocument,
      secondary: new FakeDocument(),
      surfaceHost: h.mounts.get(WINDOW_ID) as unknown as FakeElement,
    }
  }

  test('rebinds to a secondary document, keeps raw keyboard until fresh enable, and places cursor rect there', async () => {
    const { mainDoc, secondary, surfaceHost } = await openWithSecondary()

    h.host.handleWindowFocusChanged(WINDOW_ID)
    deliverState(h, {
      focusGen: 1,
      enabled: true,
      cursorRect: { x: 5, y: 6, width: 1, height: 18 },
    })
    expect(h.host.imeActive).toBe(true)
    expect(imeFieldsIn(mainDoc)).toHaveLength(1)

    // Move the same Wayland window to the secondary document.
    h.host.retireWindowSeat(WINDOW_ID)
    adoptHostInto(secondary, surfaceHost, 100, 80)
    h.posted.length = 0
    h.host.handleWindowFocusChanged(WINDOW_ID)

    expect(imeFieldsIn(mainDoc)).toHaveLength(0)
    const sideFields = imeFieldsIn(secondary)
    expect(sideFields).toHaveLength(1)
    const sideIme = sideFields[0]!
    expect(sideIme.dataset.windowId).toBeUndefined()
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(true)
    expect(secondary.activeElement).toBe(surfaceHost)
    expect(h.host.imeActive).toBe(false)

    // Fresh KeyboardEnter carries monotonic focusGen = 2.
    const enter = h.posted.find((m) => m.type === WorkerInType.KeyboardEnter)
    expect(enter).toMatchObject({ type: WorkerInType.KeyboardEnter, focusGen: 2 })

    // Ordinary raw keyboard works before the guest sends a fresh enable+commit.
    const pressA = keyEvent(System.Linux, 'KeyA', 'a', {}) as KeyboardEvent
    expect(h.host.handleKeyDown(pressA)).toBe(KeyForwardResult.Consumed)

    // Fresh enable for focusGen = 2 activates and places the secondary IME at owning cursor rect.
    deliverState(h, {
      focusGen: 2,
      enabled: true,
      cursorRect: { x: 25, y: 15, width: 1, height: 18 },
    })
    expect(h.host.imeActive).toBe(true)
    expect(secondary.activeElement).toBe(sideIme)
    expect(sideIme.style).toMatchObject({ left: '125px', top: '95px' })

    // Clipboard paste on the secondary document routes through the owning document.
    const pasteEvent = Object.assign(new FakeEvent('paste'), {
      clipboardData: { getData: () => 'from-secondary' },
    })
    sideIme.dispatchEvent(pasteEvent)
    expect(h.posted.at(-1)).toEqual({
      type: WorkerInType.SetHostSelection,
      text: 'from-secondary',
    })
  })

  test('rejects stale disabled/enabled replies and never revives enablement from a connection-only cache', async () => {
    h = createHostHarness({}, { platform: System.Linux })
    await mapToplevel(h)
    await openSecondToplevel(h)

    // Focus wl-1 (gen 1) and enable text input.
    h.host.handleWindowFocusChanged('wl-1')
    deliverState(h, { surfaceId: 10, surfaceIncarnation: 1, focusGen: 1, enabled: true })
    expect(h.host.imeActive).toBe(true)

    // Switch to sibling wl-2 on the same connection (gen 2): old enable bit MUST NOT revive.
    h.host.handleWindowFocusChanged('wl-2')
    expect(h.host.imeActive).toBe(false)

    // Stale enable from gen 1 cannot revive wl-2.
    deliverState(h, { surfaceId: 10, surfaceIncarnation: 1, focusGen: 1, enabled: true })
    expect(h.host.imeActive).toBe(false)

    // Wrong surface incarnation on gen 2 is rejected.
    deliverState(h, { surfaceId: 11, surfaceIncarnation: 99, focusGen: 2, enabled: true })
    expect(h.host.imeActive).toBe(false)

    // Fresh enable for wl-2 (gen 2, incarnation 2) succeeds.
    deliverState(h, { surfaceId: 11, surfaceIncarnation: 2, focusGen: 2, enabled: true })
    expect(h.host.imeActive).toBe(true)

    // Stale disabled replies from gen 1 (leave + explicit disable) cannot turn off gen 2.
    deliverState(h, { surfaceId: null, surfaceIncarnation: null, focusGen: 1, enabled: false })
    deliverState(h, { surfaceId: 10, surfaceIncarnation: 1, focusGen: 1, enabled: false })
    deliverState(h, { surfaceId: 11, surfaceIncarnation: 2, focusGen: 1, enabled: false })
    expect(h.host.imeActive).toBe(true)
  })

  test('settles completed edits once and retires unfinished preedit before ordered keyboard leave', async () => {
    h = createHostHarness({}, { platform: System.Linux })
    await mapToplevel(h)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    deliverState(h, { focusGen: 1, enabled: true })
    const ime = document.activeElement as unknown as FakeElement

    // Completed edit followed by WebKit-style insertCompositionText input commits exactly once.
    h.posted.length = 0
    sendIme(ime, 'compositionstart', '')
    sendIme(ime, 'compositionupdate', 'に')
    sendIme(ime, 'compositionend', '日本')
    sendIme(ime, 'input', '日本', 'insertCompositionText')
    const commits = h.posted.flatMap((m) =>
      m.type === WorkerInType.TextInputCommit ? [m.commit] : [],
    )
    expect(commits.map(({ preeditText, commitText }) => [preeditText, commitText])).toEqual([
      ['に', null],
      [null, '日本'],
    ])

    // Unfinished preedit on forced loss retires '' strictly BEFORE KeyboardLeave.
    h.posted.length = 0
    sendIme(ime, 'compositionstart', '')
    sendIme(ime, 'compositionupdate', 'か')
    h.host.retireWindowSeat(WINDOW_ID)
    // Late composition events after forced loss must produce nothing.
    sendIme(ime, 'compositionupdate', 'かん')
    sendIme(ime, 'compositionend', '漢')

    const ordered = h.posted.filter(
      (m) => m.type === WorkerInType.TextInputCommit || m.type === WorkerInType.KeyboardLeave,
    )
    expect(ordered).toEqual([
      expect.objectContaining({
        type: WorkerInType.TextInputCommit,
        focusGen: 1,
        commit: expect.objectContaining({ preeditText: 'か', commitText: null }),
      }),
      expect.objectContaining({
        type: WorkerInType.TextInputCommit,
        focusGen: 1,
        commit: expect.objectContaining({ preeditText: '', commitText: null }),
      }),
      expect.objectContaining({
        type: WorkerInType.KeyboardLeave,
        connectionGen: 1,
        surfaceId: 10,
      }),
    ])
  })

  test('never blurs/removes a focused dying field during pagehide and never reuses a dead field', async () => {
    const { mainDoc, secondary, surfaceHost } = await openWithSecondary()

    adoptHostInto(secondary, surfaceHost, 40, 30)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    deliverState(h, { focusGen: 1, enabled: true })
    const dyingIme = secondary.activeElement!
    expect(dyingIme.className).toBe(FIELD_CLASS)

    h.posted.length = 0
    sendIme(dyingIme, 'compositionstart', '')
    sendIme(dyingIme, 'compositionupdate', 'あ')

    // pagehide retires preedit and keyboard leave without blurring or removing the dying node.
    secondary.defaultView.dispatchEvent(new FakeEvent('pagehide'))
    expect(secondary.activeElement).toBe(dyingIme)
    expect(dyingIme.isConnected).toBe(true)
    expect(h.host.imeActive).toBe(false)
    expect(h.host.acceptsInput(dyingIme as unknown as EventTarget)).toBe(false)

    const leaveOrder = h.posted.map((m) => m.type)
    const preeditIdx = leaveOrder.lastIndexOf(WorkerInType.TextInputCommit)
    const leaveIdx = leaveOrder.indexOf(WorkerInType.KeyboardLeave)
    expect(preeditIdx).toBeGreaterThanOrEqual(0)
    expect(leaveIdx).toBeGreaterThan(preeditIdx)

    // Attempts to focus during/after pagehide on the dying document do nothing.
    h.host.handleWindowFocusChanged(WINDOW_ID)
    h.host.restoreWindowDomFocus(WINDOW_ID)
    expect(secondary.activeElement).toBe(dyingIme)

    // Adopting back to Main allocates a brand-new field and never reuses the dead one.
    adoptHostInto(mainDoc, surfaceHost, 10, 10)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    deliverState(h, { focusGen: 2, enabled: true })
    const freshIme = mainDoc.activeElement!
    expect(freshIme).not.toBe(dyingIme)
    expect(freshIme.className).toBe(FIELD_CLASS)
    expect(freshIme.ownerDocument).toBe(mainDoc)
    expect(h.host.imeActive).toBe(true)
  })

  test('retired and hiding seats never accept keyboard, pointer, wheel, focus restore, or setInputEnabled re-entry', async () => {
    const { secondary, surfaceHost } = await openWithSecondary()

    // Case 1: explicit retireWindowSeat before adoption.
    h.host.handleWindowFocusChanged(WINDOW_ID)
    surfaceHost.dispatchEvent(new FakeEvent('pointerover', { clientX: 10, clientY: 10 }))
    expect(h.host.acceptsInput(surfaceHost as unknown as EventTarget)).toBe(true)
    expect(h.host.handleKeyDown(keyEvent(System.Linux, 'KeyA', 'a', {}) as KeyboardEvent)).toBe(
      KeyForwardResult.Consumed,
    )

    h.posted.length = 0
    h.host.retireWindowSeat(WINDOW_ID)
    expect(h.posted.some((m) => m.type === WorkerInType.KeyboardLeave)).toBe(true)
    expect(h.posted.some((m) => m.type === WorkerInType.PointerLeave)).toBe(true)

    h.posted.length = 0
    expect(h.host.acceptsInput(surfaceHost as unknown as EventTarget)).toBe(false)
    expect(h.host.handleKeyDown(keyEvent(System.Linux, 'KeyB', 'b', {}) as KeyboardEvent)).toBe(
      KeyForwardResult.Ignored,
    )
    expect(h.host.handleKeyUp(keyEvent(System.Linux, 'KeyA', 'a', {}) as KeyboardEvent)).toBe(false)
    const other = document.createElement('button')
    other.focus()
    h.host.restoreWindowDomFocus(WINDOW_ID)
    expect(document.activeElement).toBe(other)
    h.host.setInputEnabled(false)
    h.host.setInputEnabled(true)
    surfaceHost.dispatchEvent(new FakeEvent('pointerover', { clientX: 12, clientY: 12 }))
    surfaceHost.dispatchEvent(new FakeEvent('pointermove', { clientX: 14, clientY: 14 }))
    surfaceHost.dispatchEvent(
      new FakeEvent('pointerdown', { clientX: 14, clientY: 14, buttons: 1 }),
    )
    surfaceHost.dispatchEvent(new FakeEvent('wheel', { clientX: 14, clientY: 14, deltaY: 10 }))
    expect(h.posted.filter((m) => m.type !== WorkerInType.InputEnabled)).toEqual([])

    // Case 2: hiding document via pagehide while surfaceHost stays connected and focused.
    adoptHostInto(secondary, surfaceHost, 20, 30)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    surfaceHost.dispatchEvent(new FakeEvent('pointerover', { clientX: 25, clientY: 35 }))
    expect(secondary.activeElement).toBe(surfaceHost)
    expect(h.host.acceptsInput(surfaceHost as unknown as EventTarget)).toBe(true)

    secondary.defaultView.dispatchEvent(new FakeEvent('pagehide'))
    expect(secondary.activeElement).toBe(surfaceHost)
    h.posted.length = 0
    expect(h.host.acceptsInput(surfaceHost as unknown as EventTarget)).toBe(false)
    expect(h.host.handleKeyDown(keyEvent(System.Linux, 'KeyC', 'c', {}) as KeyboardEvent)).toBe(
      KeyForwardResult.Ignored,
    )
    expect(h.host.handleKeyUp(keyEvent(System.Linux, 'KeyC', 'c', {}) as KeyboardEvent)).toBe(false)
    h.host.setInputEnabled(false)
    h.host.setInputEnabled(true)
    surfaceHost.dispatchEvent(new FakeEvent('pointerover', { clientX: 26, clientY: 36 }))
    surfaceHost.dispatchEvent(new FakeEvent('pointermove', { clientX: 28, clientY: 38 }))
    surfaceHost.dispatchEvent(
      new FakeEvent('pointerdown', { clientX: 28, clientY: 38, buttons: 1 }),
    )
    surfaceHost.dispatchEvent(new FakeEvent('wheel', { clientX: 28, clientY: 38, deltaY: 10 }))
    expect(h.posted.filter((m) => m.type !== WorkerInType.InputEnabled)).toEqual([])
  })

  test('ownsImeField enforces private window ownership, sole live field, and rejects dead or unowned fields', async () => {
    const { mainDoc, secondary, surfaceHost } = await openWithSecondary()

    // Initial unowned Main textarea never matches any Wayland window.
    const initialIme = imeFieldsIn(mainDoc)[0]!
    expect(h.host.ownsImeField(WINDOW_ID, initialIme as unknown as EventTarget)).toBe(false)

    // Focusing WINDOW_ID on secondary binds private ownership.
    adoptHostInto(secondary, surfaceHost, 40, 20)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    const sideIme = imeFieldsIn(secondary)[0]!
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(true)
    expect(h.host.ownsImeField('wl-other', sideIme as unknown as EventTarget)).toBe(false)

    // Outside textarea never matches.
    const outside = secondary.createElement('textarea')
    secondary.body.append(outside)
    expect(h.host.ownsImeField(WINDOW_ID, outside as unknown as EventTarget)).toBe(false)

    // Ownership survives focus temporarily moving to a non-Wayland window for first-key reconciliation.
    h.host.handleWindowFocusChanged(null)
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(true)

    // Duplicate .wos-ime-input makes the field ambiguous.
    const duplicate = secondary.createElement('textarea')
    duplicate.className = FIELD_CLASS
    secondary.body.append(duplicate)
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(false)
    duplicate.remove()
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(true)

    // Inert or disabled field is rejected.
    sideIme.inert = true
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(false)
    sideIme.inert = false
    h.host.setInputEnabled(false)
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(false)
    h.host.setInputEnabled(true)
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(true)

    // Retiring the seat clears ownership.
    h.host.retireWindowSeat(WINDOW_ID)
    expect(h.host.ownsImeField(WINDOW_ID, sideIme as unknown as EventTarget)).toBe(false)

    // Re-focusing then hiding via pagehide leaves dying textarea connected & focused, but ownsImeField is false.
    h.host.handleWindowFocusChanged(WINDOW_ID)
    deliverState(h, { focusGen: 2, enabled: true })
    const dyingIme = secondary.activeElement!
    expect(h.host.ownsImeField(WINDOW_ID, dyingIme as unknown as EventTarget)).toBe(true)
    secondary.defaultView.dispatchEvent(new FakeEvent('pagehide'))
    expect(dyingIme.isConnected).toBe(true)
    expect(secondary.activeElement).toBe(dyingIme)
    expect(h.host.ownsImeField(WINDOW_ID, dyingIme as unknown as EventTarget)).toBe(false)
  })

  test('unifies pagehide watching across IME/touch/clipboard, unbinds DocumentClipboard on close, and preserves closed docs without pagehide', async () => {
    const { mainDoc, secondary, surfaceHost } = await openWithSecondary()

    // Focus on secondary binds clipboard + one shared pagehide watcher.
    adoptHostInto(secondary, surfaceHost, 40, 20)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    expect(secondary.body.listenerCount('paste')).toBe(1)
    expect(secondary.body.listenerCount('copy')).toBe(1)
    expect(secondary.defaultView.listenerCount('pagehide')).toBe(1)

    // Moving focus back to Main must keep secondary watched so pagehide unbinds DocumentClipboard.
    h.host.retireWindowSeat(WINDOW_ID)
    adoptHostInto(mainDoc, surfaceHost, 10, 10)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    expect(secondary.defaultView.listenerCount('pagehide')).toBe(1)
    secondary.defaultView.dispatchEvent(new FakeEvent('pagehide'))
    expect(secondary.body.listenerCount('paste')).toBe(0)
    expect(secondary.body.listenerCount('copy')).toBe(0)
    expect(secondary.defaultView.listenerCount('pagehide')).toBe(0)

    // Touch-only document pagehide also marks doc hiding for IME/pointer (even while view.closed is false).
    const touchDoc = new FakeDocument()
    const secondHost = await openSecondToplevel(h)
    adoptHostInto(touchDoc, secondHost, 50, 50)
    // Hover and touch wl-2 on touchDoc while keyboard focus stays on Main (wl-1).
    secondHost.dispatchEvent(new FakeEvent('pointerover', { clientX: 55, clientY: 55 }))
    secondHost.dispatchEvent(
      new FakeEvent('pointerdown', {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 55,
        clientY: 55,
      }),
    )
    expect(touchDoc.defaultView.listenerCount('pagehide')).toBe(1)

    h.posted.length = 0
    touchDoc.defaultView.dispatchEvent(new FakeEvent('pagehide'))
    expect(h.posted.some((m) => m.type === WorkerInType.TouchCancel)).toBe(true)
    expect(h.posted.some((m) => m.type === WorkerInType.PointerLeave)).toBe(true)
    expect(touchDoc.defaultView.listenerCount('pagehide')).toBe(0)

    // Attempting to enter keyboard on wl-2 while touchDoc is hiding must not mount or focus an IME field.
    h.host.handleWindowFocusChanged('wl-2')
    expect(imeFieldsIn(touchDoc)).toHaveLength(0)
    expect(touchDoc.body.listenerCount('paste')).toBe(0)

    // Closed document discovered without pagehide preserves its textarea instead of calling remove().
    const closedDoc = new FakeDocument()
    adoptHostInto(closedDoc, surfaceHost, 30, 30)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    const closedIme = imeFieldsIn(closedDoc)[0]!
    Object.assign(closedDoc.defaultView, { closed: true })
    adoptHostInto(mainDoc, surfaceHost, 10, 10)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    expect(closedIme.isConnected).toBe(true)
    expect(imeFieldsIn(mainDoc)).toHaveLength(1)
  })

  test('applyState reads and applies surfaceHost origin strictly before positioning and focusing the IME field', async () => {
    const { secondary, surfaceHost } = await openWithSecondary()

    adoptHostInto(secondary, surfaceHost, 100, 80)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    const sideIme = imeFieldsIn(secondary)[0]!
    const positionsAtFocus: { left: string; top: string }[] = []
    const origFocus = sideIme.focus.bind(sideIme)
    sideIme.focus = () => {
      positionsAtFocus.push({ left: sideIme.style.left ?? '', top: sideIme.style.top ?? '' })
      origFocus()
    }

    // Deliver fresh enable WITHOUT any prior handleLayoutReported().
    deliverState(h, {
      focusGen: 1,
      enabled: true,
      cursorRect: { x: 25, y: 15, width: 1, height: 18 },
    })

    expect(positionsAtFocus).toEqual([{ left: '125px', top: '95px' }])
    expect(secondary.activeElement).toBe(sideIme)
  })
})

describe('worker-tagged text-input focus generations', () => {
  const page = installPage()

  test('worker tags text-input replies with focusGen and drops stale-generation commits', async () => {
    const manager = 40
    const field = 41
    await page().send(
      getKeyboard,
      draw(Id.Parent, Id.WideBuffer),
      bindWaylandGlobal(11, InterfaceName.ZwpTextInputManagerV3, 1, manager),
      encodeWaylandReq(
        manager,
        InterfaceName.ZwpTextInputManagerV3,
        ZwpTextInputManagerV3Request.GetTextInput,
        [field, Id.Seat],
      ),
    )
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })

    const { host, engine } = page().host
    const winId = engine.focusedId!
    const enableField = async () => {
      page().step()
      await page().send(
        encodeWaylandReq(field, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Enable),
        encodeWaylandReq(field, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Commit),
      )
      expect(host.imeActive).toBe(true)
    }

    host.handleWindowFocusChanged(winId)
    await enableField()

    // Re-enter with a fresh focus generation (simulating same-ID move).
    host.retireWindowSeat(winId)
    host.handleWindowFocusChanged(winId)
    await enableField()

    const postWorkerCommit = async (focusGen: number, commitText: string) => {
      page().gate.session.handleMessage({
        type: WorkerInType.TextInputCommit,
        connectionGen: 1,
        surfaceId: Id.Parent,
        surfaceIncarnation: 1,
        focusGen,
        commit: {
          preeditText: null,
          preeditBeginByte: 0,
          preeditEndByte: 0,
          commitText,
          deleteBeforeBytes: 0,
          deleteAfterBytes: 0,
        },
      })
      await page().send()
    }

    // Directly send a stale focusGen=1 commit to the worker; it must be dropped.
    await postWorkerCommit(1, 'stale')
    expect(eventsOf(page(), field, ZwpTextInputV3Event.CommitString)).toHaveLength(0)

    // Matching focusGen=2 commit succeeds.
    await postWorkerCommit(2, 'fresh')
    expect(eventsOf(page(), field, ZwpTextInputV3Event.CommitString)).toHaveLength(1)
  })
})
