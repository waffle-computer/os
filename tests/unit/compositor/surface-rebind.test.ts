import { describe, expect, test } from 'bun:test'
import { WorkerOutType } from '../../../src/compositor/worker-protocol'
import { MAIN_OUTPUT, WmCommandKind } from '../../../src/wm'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import { commitOf, installHostGlobals, makeRegistration, makeShmCommit } from './host-harness'
import { SIDE_OUTPUT, setupMultiDesktopHostEnv } from './multi-output-helpers'

type RebindEnv = ReturnType<typeof setupMultiDesktopHostEnv>

function canvasesOf(hostEl: HTMLElement): FakeElement[] {
  return (hostEl as unknown as FakeElement).children.filter((el) => el.tagName === 'CANVAS')
}

async function mapWindowWithSubsurface(env: RebindEnv, x = 12, y = 18): Promise<void> {
  env.receive({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
  env.receive(commitOf(makeShmCommit(80, 60, { surfaceId: 11 })))
  env.receive(
    commitOf(
      makeShmCommit(200, 150, {
        surfaceId: 10,
        subsurfacesAbove: [{ surfaceId: 11, incarnation: 1, link: 1, x, y }],
      }),
    ),
  )
  await env.flush()
}

async function openPopupOnWindow(env: RebindEnv): Promise<FakeElement> {
  await env.mapShmWindow()
  env.receive({
    type: WorkerOutType.PopupRegistered,
    snapshot: {
      connectionGen: 1,
      popupId: 50,
      popupIncarnation: 1,
      surfaceId: 51,
      surfaceIncarnation: 1,
      parentSurfaceId: 10,
      parentSurfaceIncarnation: 1,
      grabbed: false,
    },
  })
  env.receive(commitOf(makeShmCommit(100, 60, { surfaceId: 51 })))
  await env.flush()
  return env.display.canvases.get(2)! as unknown as FakeElement
}

async function attachSubsurfaceToSideWindow(env: RebindEnv, x: number, y: number) {
  await env.mapShmWindow(240, 180)
  expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(true)
  env.receive(commitOf(makeShmCommit(80, 60, { surfaceId: 11 })))
  await env.flush()
  const initialSubCanvas = env.display.canvases.get(2)! as unknown as FakeElement
  expect(initialSubCanvas.ownerDocument).toBe(env.mainDoc)
  env.display.holdRebind = true
  const attachAt = (nextX: number, nextY: number) =>
    env.receive(
      commitOf(
        makeShmCommit(240, 180, {
          surfaceId: 10,
          subsurfacesAbove: [{ surfaceId: 11, incarnation: 1, link: 1, x: nextX, y: nextY }],
        }),
      ),
    )
  attachAt(x, y)
  await env.flush()
  return { initialSubCanvas, attachAt }
}

async function moveAndMountOnSideDoc(env: RebindEnv) {
  await env.mapShmWindow()
  expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(true)
  const surfaceHost = env.mounts.get('wl-1')! as unknown as FakeElement
  const [canvasB] = canvasesOf(surfaceHost as unknown as HTMLElement)
  env.sideDoc.body.append(surfaceHost)
  return { surfaceHost, canvasB: canvasB! }
}

async function registerTransientOnSideParent(env: RebindEnv): Promise<number> {
  await env.mapShmWindow()
  env.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 'wl-1', output: SIDE_OUTPUT }])
  expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(true)
  const rebindsBefore = env.display.rebinds.length
  env.receive({
    type: WorkerOutType.ToplevelRegistered,
    registration: makeRegistration({ toplevelId: 21, surfaceId: 12, parentToplevelId: 20 }),
  })
  return rebindsBefore
}

function trackBlur(target: FakeElement): { readonly blurred: () => boolean } {
  let didBlur = false
  target.blur = () => {
    didBlur = true
  }
  return { blurred: () => didBlur }
}

function assertRecoveredMainCanvas(
  env: RebindEnv,
  surfaceHost: FakeElement,
  oldCanvas: FakeElement,
): void {
  const [canvasA2] = canvasesOf(surfaceHost as unknown as HTMLElement)
  expect(canvasA2).toBeDefined()
  expect(canvasA2).not.toBe(oldCanvas)
  expect(canvasA2!.ownerDocument).toBe(env.mainDoc)
  expect(canvasA2!.dataset.surface).toBe('10')
  expect(oldCanvas.ownerDocument).toBe(env.sideDoc)
  expect(env.errors).toEqual([])
}

describe('CompositorHost cross-document DisplaySurface.rebindSink', () => {
  installHostGlobals()

  test('moves a window tree A -> B -> A using fresh canvases and rebindSink without adopting old canvases', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      await mapWindowWithSubsurface(env)

      const surfaceHost = env.mounts.get('wl-1')!
      const [rootA, subA] = canvasesOf(surfaceHost)
      expect(rootA?.ownerDocument).toBe(env.mainDoc)
      expect(subA?.ownerDocument).toBe(env.mainDoc)
      expect(rootA?.dataset.surface).toBe('10')
      expect(subA?.dataset.surface).toBe('11')
      expect(env.display.rebinds).toHaveLength(0)

      // Move A -> B: fresh canvases created in B, old canvases stay owned by Main (never adoptNode'd).
      expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(true)
      expect(surfaceHost.ownerDocument).toBe(env.asSideDoc)
      expect(rootA!.ownerDocument).toBe(env.mainDoc)
      expect(subA!.ownerDocument).toBe(env.mainDoc)
      expect(rootA!.parentElement).toBeNull()
      expect(subA!.parentElement).toBeNull()

      const bCanvases = canvasesOf(surfaceHost)
      expect(bCanvases).toHaveLength(2)
      const rootB = bCanvases.find((c) => c.dataset.surface === '10')!
      const subB = bCanvases.find((c) => c.dataset.surface === '11')!
      expect(rootB).not.toBe(rootA)
      expect(subB).not.toBe(subA)
      expect(rootB.ownerDocument).toBe(env.sideDoc)
      expect(subB.ownerDocument).toBe(env.sideDoc)
      expect(rootB.className).toBe('wayland-canvas')
      expect(subB.className).toBe('wayland-subsurface-canvas')
      expect(subB.style).toMatchObject({ left: '12px', top: '18px', width: '80px', height: '60px' })
      expect(env.display.rebinds).toHaveLength(2)

      // Move B -> A: fresh Main canvases created via rebindSink; B canvases untouched.
      expect(await env.host.moveWindowToDocument('wl-1', env.asMainDoc)).toBe(true)
      expect(surfaceHost.ownerDocument).toBe(env.asMainDoc)
      expect(rootB.ownerDocument).toBe(env.sideDoc)
      expect(subB.ownerDocument).toBe(env.sideDoc)
      expect(rootB.parentElement).toBeNull()
      expect(subB.parentElement).toBeNull()

      const a2Canvases = canvasesOf(surfaceHost)
      expect(a2Canvases).toHaveLength(2)
      const rootA2 = a2Canvases.find((c) => c.dataset.surface === '10')!
      const subA2 = a2Canvases.find((c) => c.dataset.surface === '11')!
      expect(rootA2).not.toBe(rootA)
      expect(rootA2).not.toBe(rootB)
      expect(rootA2.ownerDocument).toBe(env.mainDoc)
      expect(subA2.ownerDocument).toBe(env.mainDoc)
      expect(env.display.rebinds).toHaveLength(4)
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('recovers back to Main after abrupt secondary document retirement without blurring focused DOM', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      const { surfaceHost, canvasB } = await moveAndMountOnSideDoc(env)
      surfaceHost.focus()
      const blur = trackBlur(surfaceHost)

      // Abrupt secondary retirement (pagehide / abort) must not blur or remove focused DOM.
      env.sideAbort.abort()
      expect(blur.blurred()).toBe(false)
      expect(surfaceHost.isConnected).toBe(true)

      // Refuses further moves into the retired secondary document.
      expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(false)

      // Phase 2 recovery back to Main rebinds from dead B to a fresh Main canvas.
      expect(await env.host.moveWindowToDocument('wl-1', env.asMainDoc)).toBe(true)
      expect(surfaceHost.ownerDocument).toBe(env.mainDoc)
      assertRecoveredMainCanvas(env, surfaceHost, canvasB)
    } finally {
      env.dispose()
    }
  })

  test('coalesces repeated subsurface placement callbacks while rebindSink is pending and applies latest geometry', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      const rebindsBefore = 1
      const { initialSubCanvas, attachAt } = await attachSubsurfaceToSideWindow(env, 10, 20)
      expect(env.display.rebinds.length).toBe(rebindsBefore + 1)
      expect(env.display.inFlightRebinds).toBe(1)

      // Old Main canvas must not be appended into Desktop B's surfaceHost while pending.
      const surfaceHost = env.mounts.get('wl-1')!
      expect(canvasesOf(surfaceHost).map((c) => c.dataset.surface)).toEqual(['10'])

      // Repeated placement updates targeting the same Desktop B must coalesce into the in-flight rebind.
      attachAt(30, 40)
      env.receive(commitOf(makeShmCommit(90, 70, { surfaceId: 11 })))
      attachAt(50, 60)
      await env.flush()
      expect(env.display.rebinds.length).toBe(rebindsBefore + 1)
      expect(env.display.inFlightRebinds).toBe(1)

      // Settle rebind -> fresh Desktop B canvas mounts with latest geometry and preserved dataset.surface.
      env.display.settleRebinds()
      await env.flush()

      const subCanvas = canvasesOf(surfaceHost).find((c) => c.dataset.surface === '11')!
      expect(subCanvas).toBeDefined()
      expect(subCanvas.ownerDocument).toBe(env.sideDoc)
      expect(subCanvas.className).toBe('wayland-subsurface-canvas')
      expect(subCanvas.style).toMatchObject({
        left: '50px',
        top: '60px',
        width: '90px',
        height: '70px',
      })
      expect(initialSubCanvas.ownerDocument).toBe(env.mainDoc)
      expect(initialSubCanvas.parentElement).toBeNull()
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('pipelines reparenting back to Main when A -> B rebind is still in flight (even if B fails)', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      await env.mapShmWindow(200, 150, 10, 20)
      await env.mapShmWindow(200, 150, 12, 21)
      env.receive(commitOf(makeShmCommit(60, 60, { surfaceId: 11 })))
      await env.flush()

      expect(await env.host.moveWindowToDocument('wl-2', env.asSideDoc)).toBe(true)
      const rebindsBefore = env.display.rebinds.length
      const parentSub = (parentSurfaceId: number, link: number, x: number, y: number) =>
        env.receive(
          commitOf(
            makeShmCommit(200, 150, {
              surfaceId: parentSurfaceId,
              subsurfacesAbove: [{ surfaceId: 11, incarnation: 1, link, x, y }],
            }),
          ),
        )

      parentSub(10, 1, 5, 5)
      await env.flush()
      expect(env.display.rebinds.length).toBe(rebindsBefore)

      env.display.holdRebind = true
      parentSub(12, 2, 15, 25)
      await env.flush()
      expect(env.display.rebinds.length).toBe(rebindsBefore + 1)

      // Before B settles, reparent subsurface 11 back to wl-1 on Main -> must pipeline a fresh Main rebind.
      parentSub(10, 3, 7, 9)
      await env.flush()
      expect(env.display.rebinds.length).toBe(rebindsBefore + 2)

      // Fail req1 (B died), then settle req2 (Main) -> final canvas lands cleanly on Main with zero errors.
      env.display.failRebinds(new Error('Target document closed'), 1)
      env.display.settleRebinds(1)
      await env.flush()

      const win1Host = env.mounts.get('wl-1')!
      const subFinal = canvasesOf(win1Host).find((c) => c.dataset.surface === '11')!
      expect(subFinal).toBeDefined()
      expect(subFinal.ownerDocument).toBe(env.mainDoc)
      expect(subFinal.style).toMatchObject({ left: '7px', top: '9px' })
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('handles concurrent surface disposal while rebindSink is in flight without errors or leaked canvases', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      await env.mapShmWindow()

      env.display.holdRebind = true
      const movePromise = env.host.moveWindowToDocument('wl-1', env.asSideDoc)
      expect(env.display.inFlightRebinds).toBe(1)
      const pendingCanvas = env.display.rebinds[0]!.canvas as unknown as FakeElement

      env.receive({
        type: WorkerOutType.SurfaceRetired,
        connectionGen: 1,
        surfaceId: 10,
        surfaceIncarnation: 1,
      })

      expect(await movePromise).toBe(false)
      expect(pendingCanvas.parentElement).toBeNull()
      expect(env.fullRefreshes()).toEqual([])
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('triggers SurfaceFullRefresh on retainedLost and failed live rebind, but stays quiet when target doc dies', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      await env.mapShmWindow()

      // 1. retainedLost: true triggers SurfaceFullRefresh while still mounting the fresh canvas.
      env.display.nextRebindResult = { republished: false, retainedLost: true }
      expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(true)
      expect(env.fullRefreshes()).toEqual([10])
      expect(canvasesOf(env.mounts.get('wl-1')!)).toHaveLength(1)
      expect(env.errors).toEqual([])

      // 2. Failed rebind on live Main requests SurfaceFullRefresh and reports error without leaking canvas.
      env.display.holdRebind = true
      const failedMove = env.host.moveWindowToDocument('wl-1', env.asMainDoc)
      const failedCanvas = env.display.rebinds.at(-1)!.canvas as unknown as FakeElement
      env.display.failRebinds(new Error('Context lost'))
      expect(await failedMove).toBe(false)
      expect(failedCanvas.parentElement).toBeNull()
      expect(env.fullRefreshes()).toEqual([10, 10])
      expect(env.errors).toEqual(['Context lost'])

      // Recover back to Main first so the next move genuinely targets Desktop B.
      env.display.holdRebind = false
      expect(await env.host.moveWindowToDocument('wl-1', env.asMainDoc)).toBe(true)

      // 3. Failed rebind after target document dies emits no extra error or full refresh.
      env.display.holdRebind = true
      const dyingMove = env.host.moveWindowToDocument('wl-1', env.asSideDoc)
      expect(env.display.inFlightRebinds).toBe(1)
      env.sideDoc.defaultView.dispatchEvent(new FakeEvent('pagehide'))
      env.display.failRebinds(new Error('Closed document'))
      expect(await dyingMove).toBe(false)
      expect(env.errors).toEqual(['Context lost'])
      expect(env.fullRefreshes()).toEqual([10, 10])
    } finally {
      env.dispose()
    }
  })

  test('rebinds open popup canvases across document moves instead of adopting them', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      const oldPopupCanvas = await openPopupOnWindow(env)
      expect(oldPopupCanvas.ownerDocument).toBe(env.mainDoc)

      expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(true)
      await env.flush()

      const newPopupCanvas = env.display.canvases.get(2)! as unknown as FakeElement
      expect(newPopupCanvas).not.toBe(oldPopupCanvas)
      expect(newPopupCanvas.ownerDocument).toBe(env.sideDoc)
      expect(newPopupCanvas.dataset.surface).toBe('51')
      expect(oldPopupCanvas.ownerDocument).toBe(env.mainDoc)
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('mounts transients directly in parent desktop document without rebind', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      const rebindsBefore = await registerTransientOnSideParent(env)
      env.receive(commitOf(makeShmCommit(120, 90, { surfaceId: 12 })))
      await env.flush()

      const transientCanvas = env.display.canvases.get(2)! as unknown as FakeElement
      expect(transientCanvas.ownerDocument).toBe(env.sideDoc)
      expect(transientCanvas.dataset.surface).toBe('12')
      expect(env.display.rebinds.length).toBe(rebindsBefore)
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('maps a transient on Main when its parent desktop closes between registration and first SHM commit', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      await registerTransientOnSideParent(env)

      // Close Desktop B and recover parent to Main before the transient sends its first frame.
      env.sideAbort.abort()
      env.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 'wl-1', output: MAIN_OUTPUT }])
      expect(await env.host.moveWindowToDocument('wl-1', env.asMainDoc)).toBe(true)
      expect(env.engine.get('wl-2')).toBeUndefined()
      expect(env.mounts.get('wl-2')).toBeUndefined()

      // First SHM commit must adopt the unmapped transient host to Main, present pixels, and map in WM.
      const presentsBefore = env.display.presents
      env.receive(commitOf(makeShmCommit(120, 90, { surfaceId: 12 })))
      await env.flush()

      expect(env.display.presents).toBe(presentsBefore + 1)
      expect(env.engine.get('wl-2')).toMatchObject({ output: MAIN_OUTPUT, parentId: 'wl-1' })
      const transientHost = env.mounts.get('wl-2')!
      expect(transientHost).toBeDefined()
      expect(transientHost.ownerDocument).toBe(env.asMainDoc)
      const transientCanvases = canvasesOf(transientHost)
      expect(transientCanvases).toHaveLength(1)
      expect(transientCanvases[0]!.ownerDocument).toBe(env.mainDoc)
      expect(transientCanvases[0]!.dataset.surface).toBe('12')
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('succeeds when a child subsurface retires mid-retirement while the root survives', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      await mapWindowWithSubsurface(env, 10, 12)
      expect(await env.host.moveWindowToDocument('wl-1', env.asSideDoc)).toBe(true)

      env.sideAbort.abort()
      env.display.holdRebind = true
      const recoverPromise = env.host.moveWindowToDocument('wl-1', env.asMainDoc)
      expect(env.display.inFlightRebinds).toBe(2)

      // Child subsurface 11 retires mid-retirement; root surface 10 settles cleanly on Main.
      env.receive({
        type: WorkerOutType.SurfaceRetired,
        connectionGen: 1,
        surfaceId: 11,
        surfaceIncarnation: 1,
      })
      env.display.settleRebinds()

      expect(await recoverPromise).toBe(true)
      const surfaceHost = env.mounts.get('wl-1')!
      expect(surfaceHost.ownerDocument).toBe(env.asMainDoc)
      const remaining = canvasesOf(surfaceHost)
      expect(remaining).toHaveLength(1)
      expect(remaining[0]!.dataset.surface).toBe('10')
      expect(remaining[0]!.ownerDocument).toBe(env.mainDoc)
      expect(env.errors).toEqual([])
    } finally {
      env.dispose()
    }
  })

  test('separates a directly focused transferred canvas in Phase 2 before adopting its host to Main', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      const { surfaceHost, canvasB } = await moveAndMountOnSideDoc(env)
      expect(canvasB).toBeDefined()
      canvasB.tabIndex = 0
      canvasB.focus()
      const blur = trackBlur(canvasB)

      // Phase 1 must leave focused DOM inside the dying document undisturbed.
      env.sideAbort.abort()
      expect(blur.blurred()).toBe(false)
      expect(canvasB.isConnected).toBe(true)
      expect(env.sideDoc.activeElement).toBe(canvasB)

      // Phase 2 must detach canvasB BEFORE adopting surfaceHost so canvasB never becomes Main-owned.
      const rebindsBefore = env.display.rebinds.length
      expect(await env.host.moveWindowToDocument('wl-1', env.asMainDoc)).toBe(true)
      expect(env.display.rebinds.length).toBe(rebindsBefore + 1)
      expect(surfaceHost.ownerDocument).toBe(env.mainDoc)
      expect(canvasB.parentElement).toBeNull()
      assertRecoveredMainCanvas(env, surfaceHost, canvasB)
    } finally {
      env.dispose()
    }
  })

  test('recovers a popup after a failed rebind on the next same-size frame', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      const oldPopupCanvas = await openPopupOnWindow(env)
      expect(oldPopupCanvas.ownerDocument).toBe(env.mainDoc)

      // Move root to Desktop B; let root succeed, then fail the popup's rebindSink.
      env.display.holdRebind = true
      const moving = env.host.moveWindowToDocument('wl-1', env.asSideDoc)
      expect(env.display.inFlightRebinds).toBe(1)
      env.display.settleRebinds(1)
      expect(await moving).toBe(true)
      expect(env.display.inFlightRebinds).toBe(1)
      env.display.failRebinds(new Error('Popup context lost'), 1)
      await env.flush()

      const popupRoot = env.sideDoc.body.findFirst((el) => el.dataset.popup === '50')!
      const popupHost = popupRoot.children[0]!
      expect(popupHost.ownerDocument).toBe(env.sideDoc)
      expect(canvasesOf(popupHost as unknown as HTMLElement)).toHaveLength(0)
      expect(env.fullRefreshes()).toEqual([51])
      expect(env.errors).toEqual(['Popup context lost'])

      // A subsequent same-size popup frame must retry rebindSink and populate the popup canvas.
      env.display.holdRebind = false
      const presentsBefore = env.display.presents
      env.receive(commitOf(makeShmCommit(100, 60, { surfaceId: 51 })))
      await env.flush()

      const recovered = canvasesOf(popupHost as unknown as HTMLElement)
      expect(recovered).toHaveLength(1)
      expect(recovered[0]!).not.toBe(oldPopupCanvas)
      expect(recovered[0]!.ownerDocument).toBe(env.sideDoc)
      expect(recovered[0]!.dataset.surface).toBe('51')
      expect(env.display.canvases.get(2)).toBe(recovered[0]! as unknown as HTMLCanvasElement)
      expect(env.display.presents).toBe(presentsBefore + 1)
      expect(oldPopupCanvas.ownerDocument).toBe(env.mainDoc)
    } finally {
      env.dispose()
    }
  })

  test('recovers a subsurface after a failed rebind on the next same-size frame', async () => {
    const env = setupMultiDesktopHostEnv()
    try {
      const { initialSubCanvas: oldSubCanvas } = await attachSubsurfaceToSideWindow(env, 14, 22)
      expect(env.display.inFlightRebinds).toBe(1)
      env.display.failRebinds(new Error('Subsurface context lost'), 1)
      await env.flush()

      const surfaceHost = env.mounts.get('wl-1')!
      expect(canvasesOf(surfaceHost).map((c) => c.dataset.surface)).toEqual(['10'])
      expect(env.fullRefreshes()).toEqual([11])
      expect(env.errors).toEqual(['Subsurface context lost'])

      // A subsequent same-size subsurface frame must retry rebindSink and mount at the same geometry.
      env.display.holdRebind = false
      const presentsBefore = env.display.presents
      env.receive(commitOf(makeShmCommit(80, 60, { surfaceId: 11 })))
      await env.flush()

      const subCanvas = canvasesOf(surfaceHost).find((c) => c.dataset.surface === '11')!
      expect(subCanvas).toBeDefined()
      expect(subCanvas).not.toBe(oldSubCanvas)
      expect(subCanvas.ownerDocument).toBe(env.sideDoc)
      expect(subCanvas.className).toBe('wayland-subsurface-canvas')
      expect(subCanvas.style).toMatchObject({
        left: '14px',
        top: '22px',
        width: '80px',
        height: '60px',
      })
      expect(env.display.presents).toBe(presentsBefore + 1)
      expect(oldSubCanvas.ownerDocument).toBe(env.mainDoc)
    } finally {
      env.dispose()
    }
  })
})
