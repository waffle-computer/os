import { describe, expect, test } from 'bun:test'
import type { Rect } from '../../../src/compositor/ports'
import { WorkerOutType, type SurfaceCommitPayload } from '../../../src/compositor/worker-protocol'
import { LayoutConst, WmCommandKind } from '../../../src/wm'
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

describe('The host places a surface by its window geometry', () => {
  installHostGlobals()

  async function withHost(run: (h: HostHarness) => Promise<void>): Promise<void> {
    const h = createHostHarness()
    try {
      await run(h)
    } finally {
      h.dispose()
    }
  }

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
