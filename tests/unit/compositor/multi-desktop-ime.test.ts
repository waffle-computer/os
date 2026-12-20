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
    expect(sideIme.dataset.windowId).toBe(WINDOW_ID)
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
    // Open a second sibling toplevel on the same connection.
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
