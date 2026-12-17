import { describe, expect, test } from 'bun:test'
import type { Rect } from '../../../src/compositor/ports'
import { WlPointerButtonState } from '../../../src/compositor/protocol/enums'
import {
  WorkerInType,
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerInMessage,
} from '../../../src/compositor/worker-protocol'
import { LayoutConst, WmCommandKind, type ConfigureSerial } from '../../../src/wm'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import {
  createHostHarness,
  installHostGlobals,
  makeRegistration,
  makeShmCommit,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'

const POPUP_SURFACE = 30
const MENU_SURFACE = 40
const SHADOWED: Rect = { x: 12, y: 10, width: 296, height: 206 }

async function commit(h: HostHarness, patch: Partial<SurfaceCommitPayload> = {}): Promise<void> {
  h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240, patch) })
  await h.flush()
}

async function openWindow(h: HostHarness, windowGeometry: Rect | null): Promise<void> {
  h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
  await commit(h, { windowGeometry })
}

async function openPopup(
  h: HostHarness,
  surfaceId: number,
  parentSurfaceId: number,
  windowGeometry: Rect | null,
): Promise<void> {
  h.deliver({
    type: WorkerOutType.PopupRegistered,
    snapshot: {
      connectionGen: 1,
      surfaceId,
      surfaceIncarnation: 1,
      popupId: surfaceId + 1,
      parentSurfaceId,
      geometry: { x: 7, y: 9, width: 64, height: 48 },
      grabbed: false,
    },
  })
  await commit(h, { surfaceId, windowGeometry })
}

function popupOf(h: HostHarness, surfaceId: number): HTMLElement {
  const layer = Array.from(h.overlay.children).find(
    ({ className }) => className === 'wos-popup-layer',
  )!
  const popups = Array.from(layer.children, (element) => element as HTMLElement)
  return popups.find((popup) => popup.dataset.surface === String(surfaceId))!
}

/** Where a surface sits against the box it shows through, and the part of it that shows. */
function placement(element: HTMLElement) {
  const { left, top, width, height, clipPath } = element.style
  return { left, top, width, height, clipPath }
}

const PLACED = {
  left: '-12px',
  top: '-10px',
  width: '320px',
  height: '240px',
  clipPath: 'inset(10px 12px 24px 12px)',
}

async function withHost(run: (h: HostHarness) => Promise<void>): Promise<void> {
  const h = createHostHarness()
  try {
    await run(h)
  } finally {
    h.dispose()
  }
}

/** Where the page shows the window's frame; the test DOM has no layout of its own. */
const FRAME_ORIGIN = 100

/** Makes the window's surface, and its canvas, report a place on the page. */
function layOut(h: HostHarness): FakeElement {
  const host = h.mounts.get(WINDOW_ID) as unknown as FakeElement
  const canvas = host.children[0]!
  const rect = () => ({
    left: FRAME_ORIGIN + Number.parseFloat(host.style.left!),
    top: FRAME_ORIGIN + Number.parseFloat(host.style.top!),
    width: 320,
    height: 240,
  })
  host.getBoundingClientRect = rect
  canvas.getBoundingClientRect = rect
  return canvas
}

describe('The host places a surface by its window geometry', () => {
  installHostGlobals()

  test('the window is the geometry, and the shadow around it lies outside the frame', async () => {
    await withHost(async (h) => {
      await openWindow(h, SHADOWED)
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 296, height: 206 })
      expect(placement(h.mounts.get(WINDOW_ID)!)).toEqual(PLACED)
    })
  })

  test('a window without one shows its whole surface', async () => {
    await withHost(async (h) => {
      await openWindow(h, null)
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 320, height: 240 })
      expect(placement(h.mounts.get(WINDOW_ID)!)).toEqual({
        left: '0px',
        top: '0px',
        width: '320px',
        height: '240px',
        clipPath: '',
      })
    })
  })

  test('a geometry that only moves shifts the surface and leaves the window manager alone', async () => {
    await withHost(async (h) => {
      await openWindow(h, SHADOWED)
      h.runs.length = 0
      await commit(h, { windowGeometry: { ...SHADOWED, x: 0, y: 0 } })
      expect(h.runs).toEqual([])
      expect(placement(h.mounts.get(WINDOW_ID)!)).toMatchObject({
        left: '0px',
        top: '0px',
        clipPath: 'inset(0px 24px 34px 0px)',
      })
    })
  })

  test('a shadow that changes around the same window leaves the window manager alone', async () => {
    await withHost(async (h) => {
      await openWindow(h, SHADOWED)
      h.runs.length = 0
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(296, 206, { windowGeometry: { ...SHADOWED, x: 0, y: 0 } }),
      })
      await h.flush()
      expect(h.runs).toEqual([])
      expect(placement(h.mounts.get(WINDOW_ID)!)).toEqual({
        left: '0px',
        top: '0px',
        width: '296px',
        height: '206px',
        clipPath: '',
      })
    })
  })

  test('a geometry that changes size on a commit without pixels resizes the window once', async () => {
    await withHost(async (h) => {
      await openWindow(h, SHADOWED)
      h.runs.length = 0
      const windowGeometry = { x: 12, y: 10, width: 200, height: 150 }
      await commit(h, { windowGeometry, pixels: null })
      await commit(h, { windowGeometry, pixels: null })
      expect(h.runs).toEqual([[WmCommandKind.CommitSize]])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 200, height: 150 })
    })
  })

  test('a popup opens against the geometry of its parent, with its own shadow outside', async () => {
    await withHost(async (h) => {
      await openWindow(h, SHADOWED)
      await openPopup(h, POPUP_SURFACE, 10, { x: 12, y: 10, width: 296, height: 206 })
      const popup = popupOf(h, POPUP_SURFACE)
      // The test DOM draws every surface at the page's origin.
      expect(popup.style).toMatchObject({ left: '19px', top: '19px', width: '64px' })
      expect(placement(popup.children[0] as HTMLElement)).toEqual(PLACED)

      await openPopup(h, MENU_SURFACE, POPUP_SURFACE, null)
      expect(popupOf(h, MENU_SURFACE).style).toMatchObject({ left: '19px', top: '19px' })
    })
  })

  test("a client's size limits hold for its content, without the title bar", async () => {
    await withHost(async (h) => {
      const fixed = { minWidth: 320, minHeight: 240, maxWidth: 320, maxHeight: 240 }
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration(fixed) })
      await commit(h)
      const { rect } = h.engine.frame.get().windows.get(WINDOW_ID)!
      expect(rect).toMatchObject({ width: 320, height: 240 + LayoutConst.TitleBarHeightPx })
    })
  })
})

describe('A window geometry that changes between commits of the window', () => {
  installHostGlobals()

  const tell = async (h: HostHarness, windowGeometry: Rect) => {
    h.deliver({
      type: WorkerOutType.WindowGeometryChanged,
      connectionGen: 1,
      surfaceId: 10,
      surfaceIncarnation: 1,
      windowGeometry,
    })
    await h.flush()
  }

  test('resizes the window, and answers no configure it had not answered before', async () => {
    await withHost(async (h) => {
      const answers = 3 as ConfigureSerial
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      await commit(h, { windowGeometry: { x: 0, y: 0, width: 420, height: 240 }, answers })
      h.commands.length = 0
      await tell(h, { x: 0, y: 0, width: 320, height: 240 })
      expect(h.commands).toEqual([
        { kind: WmCommandKind.CommitSize, id: WINDOW_ID, width: 320, height: 240, answers },
      ])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 320, height: 240 })
    })
  })

  test('takes its turn after the commit before it', async () => {
    await withHost(async (h) => {
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
      await tell(h, { x: -20, y: 0, width: 340, height: 240 })
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 340, height: 240 })
      expect(h.mounts.get(WINDOW_ID)!.style.left).toBe('20px')
    })
  })
})

describe('A window geometry that moves within its surface', () => {
  installHostGlobals()

  const MOVED: Rect = { ...SHADOWED, x: 0, y: 0 }
  const isPointer = ({ type }: WorkerInMessage) =>
    type === WorkerInType.PointerEnter ||
    type === WorkerInType.PointerMotion ||
    type === WorkerInType.PointerButton

  const POINTER = { clientX: 150.25, clientY: 140.5 }

  async function openUnderPointer(h: HostHarness): Promise<FakeElement> {
    await openWindow(h, SHADOWED)
    const canvas = layOut(h)
    canvas.dispatchEvent(new FakeEvent('pointerenter', POINTER))
    return canvas
  }

  /** Presses where the pointer already is, and returns what the client is told of it. */
  function press(h: HostHarness, canvas: FakeElement): WorkerInMessage[] {
    h.posted.length = 0
    canvas.dispatchEvent(new FakeEvent('pointerdown', POINTER))
    return h.posted.filter(isPointer)
  }

  const pressed = expect.objectContaining({
    type: WorkerInType.PointerButton,
    state: WlPointerButtonState.Pressed,
  })

  test('takes the text caret along without a layout', async () => {
    await withHost(async (h) => {
      await openWindow(h, SHADOWED)
      layOut(h)
      h.host.handleWindowFocusChanged(WINDOW_ID)
      h.deliver({
        type: WorkerOutType.TextInputState,
        event: {
          connectionGen: 1,
          surfaceId: 10,
          enabled: true,
          cursorRect: { x: 50, y: 40, width: 1, height: 18 },
        },
      })
      const caret = Array.from(h.overlay.children).find(
        ({ className }) => className === 'wos-ime-input',
      ) as HTMLElement
      expect(caret.style).toMatchObject({ left: '138px', top: '130px' })

      h.runs.length = 0
      await commit(h, { windowGeometry: MOVED, pixels: null })
      expect(caret.style).toMatchObject({ left: '150px', top: '140px' })
      expect(h.runs).toEqual([])
    })
  })

  test('tells the client where the pointer is now before it is pressed', async () => {
    await withHost(async (h) => {
      const canvas = await openUnderPointer(h)
      expect(h.posted.at(-1)).toMatchObject({ type: WorkerInType.PointerEnter, x: 62.25, y: 50.5 })

      await commit(h, { windowGeometry: MOVED })
      expect(press(h, canvas)).toEqual([
        expect.objectContaining({ type: WorkerInType.PointerMotion, x: 50.25, y: 40.5 }),
        pressed,
      ])
      expect(press(h, canvas)).toEqual([pressed])
    })
  })

  test('leaves a locked pointer where the lock began', async () => {
    await withHost(async (h) => {
      const canvas = await openUnderPointer(h)
      const doc = h.overlay.ownerDocument as unknown as FakeElement['ownerDocument']
      const requestPointerLock = async () => {
        doc.pointerLockElement = canvas
      }
      const exitPointerLock = () => {
        doc.pointerLockElement = null
      }
      Object.assign(canvas, { requestPointerLock })
      Object.assign(doc, { exitPointerLock })
      const lock = { connectionGen: 1, token: 1, surfaceId: 10, surfaceIncarnation: 1 }
      h.deliver({ type: WorkerOutType.PointerLockRequest, ...lock })
      await h.flush()
      expect(h.posted.at(-1)?.type).toBe(WorkerInType.PointerLockOutcome)

      await commit(h, { windowGeometry: MOVED })
      expect(press(h, canvas)).toEqual([pressed])
    })
  })
})
