import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  CompositorHost,
  type CompositorDesktop,
  type CompositorWmPort,
} from '../../../src/compositor/host'
import {
  PopupLayer,
  type ParentPlace,
  type PopupOutsidePress,
} from '../../../src/compositor/popup-layer'
import { NO_RULES, type PopupRules } from '../../../src/compositor/popup-placement'
import type { PopupPlacement } from '../../../src/compositor/ports'
import {
  XdgPositionerAnchor,
  XdgPositionerConstraintAdjustment,
  XdgPositionerGravity,
} from '../../../src/compositor/protocol/enums'
import { surfaceKey } from '../../../src/compositor/surface-turns'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import {
  DEFAULT_VIEWPORT,
  LayerKind,
  MAIN_OUTPUT,
  WmCommandKind,
  WmEngine,
  type Size,
  type WmCommand,
} from '../../../src/wm'
import { LayerElements, LayerSensor } from '../../../src/wm/sensors/layers'
import { FakeDocument, FakeEvent, type FakeElement } from '../wm/fake-dom'
import { ManualClock } from '../wm/harness'
import { commitOf, installHostGlobals, makeRegistration, makeShmCommit } from './host-harness'
import { createTestCompositorChannels } from './multi-output-helpers'

const MAIN_AREA: Size = { width: 1280, height: 720 }
const SIDE_AREA: Size = { width: 400, height: 300 }
const SLIDE_RULES: PopupRules = {
  ...NO_RULES,
  width: 120,
  height: 80,
  anchorRect: { x: 0, y: 0, width: 100, height: 40 },
  anchor: XdgPositionerAnchor.BottomRight,
  gravity: XdgPositionerGravity.BottomRight,
  constraintAdjustment:
    XdgPositionerConstraintAdjustment.SlideX | XdgPositionerConstraintAdjustment.SlideY,
  isReactive: true,
}

const WIN_MAIN = { connectionGen: 1, surfaceId: 1, surfaceIncarnation: 1 }
const WIN_SIDE = { connectionGen: 1, surfaceId: 2, surfaceIncarnation: 1 }
const MENU = { connectionGen: 1, surfaceId: 10, surfaceIncarnation: 1 }
const SUBMENU = { connectionGen: 1, surfaceId: 11, surfaceIncarnation: 1 }
const MAIN_MENU = { connectionGen: 2, surfaceId: 20, surfaceIncarnation: 1 }

function makeOverlayDoc() {
  const doc = new FakeDocument()
  const hostRoot = doc.createElement('main')
  doc.body.append(hostRoot)
  return {
    doc,
    asDoc: doc as unknown as Document,
    hostRoot,
    asHostRoot: hostRoot as unknown as HTMLElement,
  }
}

describe('PopupLayer per-document overlays', () => {
  let main: ReturnType<typeof makeOverlayDoc>
  let side: ReturnType<typeof makeOverlayDoc>
  let popups: PopupLayer
  let places: Map<string, ParentPlace>
  let docs: Map<string, Document>
  let told: PopupPlacement[]
  let outsidePresses: PopupOutsidePress[]
  let retirements: { readonly doc: Document; readonly grabbed: readonly number[] }[]

  beforeEach(() => {
    main = makeOverlayDoc()
    side = makeOverlayDoc()
    places = new Map()
    docs = new Map()
    told = []
    outsidePresses = []
    retirements = []

    const mainKey = surfaceKey(
      WIN_MAIN.connectionGen,
      WIN_MAIN.surfaceId,
      WIN_MAIN.surfaceIncarnation,
    )
    const sideKey = surfaceKey(
      WIN_SIDE.connectionGen,
      WIN_SIDE.surfaceId,
      WIN_SIDE.surfaceIncarnation,
    )
    docs.set(mainKey, main.asDoc)
    docs.set(sideKey, side.asDoc)
    places.set(mainKey, {
      now: { x: 320, y: 240 },
      atRest: { x: 320, y: 240 },
      isShown: true,
      document: main.asDoc,
    })
    places.set(sideKey, {
      now: { x: 320, y: 240 },
      atRest: { x: 320, y: 240 },
      isShown: true,
      document: side.asDoc,
    })

    popups = new PopupLayer(main.asHostRoot, MAIN_AREA, {
      windowPlace: (key) => places.get(key) ?? null,
      windowDocument: (key) => docs.get(key) ?? null,
      tell: (placement) => told.push(placement),
      outsidePress: (press) => outsidePresses.push(press),
      documentRetired: (doc, grabbed) => retirements.push({ doc, grabbed }),
    })
  })

  afterEach(() => popups.dispose())

  function registerAndShow(
    surface: { connectionGen: number; surfaceId: number; surfaceIncarnation: number },
    parent: { surfaceId: number; surfaceIncarnation: number },
    popupId: number,
    grabbed = false,
  ) {
    const popup = popups.register({
      connectionGen: surface.connectionGen,
      popupId,
      popupIncarnation: 1,
      surfaceId: surface.surfaceId,
      surfaceIncarnation: surface.surfaceIncarnation,
      parentSurfaceId: parent.surfaceId,
      parentSurfaceIncarnation: parent.surfaceIncarnation,
      grabbed,
    })
    popups.move(popup, { x: 10, y: 20, width: 120, height: 80 })
    popups.markMapped(popup, true)
    return popup
  }

  test('routes popups and nested submenus by exact parent identity to the parent document overlay', () => {
    const sideAbort = new AbortController()
    popups.attachDocument(side.asHostRoot, SIDE_AREA, sideAbort.signal)

    const menu = registerAndShow(MENU, WIN_SIDE, 100)
    const submenu = registerAndShow(SUBMENU, MENU, 101)
    const onMain = registerAndShow(MAIN_MENU, { surfaceId: 1, surfaceIncarnation: 1 }, 200)

    const sideOverlay = popups.overlayOf(side.asDoc)!
    const mainOverlay = popups.overlayOf(main.asDoc)!
    expect(sideOverlay.contains(menu.root)).toBe(true)
    expect(sideOverlay.contains(submenu.root)).toBe(true)
    expect(mainOverlay.contains(menu.root)).toBe(false)
    expect(mainOverlay.contains(onMain.root)).toBe(true)

    // A later popup reusing WIN_SIDE's surfaceId with incarnation 2 still tracks its exact parent chain.
    const reused = registerAndShow(
      { connectionGen: 1, surfaceId: WIN_SIDE.surfaceId, surfaceIncarnation: 2 },
      MENU,
      102,
    )
    expect(sideOverlay.contains(reused.root)).toBe(true)
    expect(reused.root.style).toMatchObject({ left: '340px', top: '280px' })

    sideAbort.abort()
  })

  test('clips to the parent document bounds and refits reactive popups on secondary resize only', () => {
    const sideAbort = new AbortController()
    popups.attachDocument(side.asHostRoot, SIDE_AREA, sideAbort.signal)

    const mainPopup = registerAndShow(
      { connectionGen: 1, surfaceId: 30, surfaceIncarnation: 1 },
      WIN_MAIN,
      300,
    )
    const sidePopup = registerAndShow(MENU, WIN_SIDE, 100)

    // Both parents sit at (320, 240); Main is 1280x720 (unconstrained), Side is 400x300 (clipped).
    popups.place({
      connectionGen: 1,
      popupId: mainPopup.popupId,
      popupIncarnation: 1,
      rules: SLIDE_RULES,
      token: null,
    })
    popups.place({
      connectionGen: 1,
      popupId: sidePopup.popupId,
      popupIncarnation: 1,
      rules: SLIDE_RULES,
      token: null,
    })

    expect(told[0]!.geometry).toEqual({ x: 100, y: 40, width: 120, height: 80 })
    // Side area 400x300 minus parent (320, 240) gives local max right=80, bottom=60 -> slides to (-40, -20).
    expect(told[1]!.geometry).toEqual({ x: -40, y: -20, width: 120, height: 80 })

    // Resizing Side refits only the reactive popup on Side.
    const countBefore = told.length
    popups.setDocumentArea(side.asDoc, { width: 360, height: 280 })
    expect(told.length).toBe(countBefore + 1)
    expect(told.at(-1)!.popupId).toBe(sidePopup.popupId)
    expect(told.at(-1)!.geometry).toEqual({ x: -80, y: -40, width: 120, height: 80 })

    sideAbort.abort()
  })

  test('dismisses grabbed popups on outside pointerdown in secondary document while sparing inside presses and other documents', () => {
    const sideAbort = new AbortController()
    const third = makeOverlayDoc()
    const thirdAbort = new AbortController()
    popups.attachDocument(side.asHostRoot, SIDE_AREA, sideAbort.signal)
    popups.attachDocument(third.asHostRoot, SIDE_AREA, thirdAbort.signal)

    const thirdWin = { connectionGen: 4, surfaceId: 44, surfaceIncarnation: 1 }
    const thirdKey = surfaceKey(
      thirdWin.connectionGen,
      thirdWin.surfaceId,
      thirdWin.surfaceIncarnation,
    )
    docs.set(thirdKey, third.asDoc)
    places.set(thirdKey, {
      now: { x: 40, y: 40 },
      atRest: { x: 40, y: 40 },
      isShown: true,
      document: third.asDoc,
    })

    // Grabbed popups on Main (conn 2), Desktop B (conn 1 + submenu), and Desktop C (conn 4).
    const onMain = registerAndShow(MAIN_MENU, WIN_MAIN, 200, true)
    const menu = registerAndShow(MENU, WIN_SIDE, 100, true)
    const submenu = registerAndShow(SUBMENU, MENU, 101, false)
    const onThird = registerAndShow(
      { connectionGen: 4, surfaceId: 45, surfaceIncarnation: 1 },
      thirdWin,
      450,
      true,
    )
    const nonGrabbed = registerAndShow(
      { connectionGen: 3, surfaceId: 40, surfaceIncarnation: 1 },
      WIN_SIDE,
      400,
      false,
    )
    expect(onMain.grabbed).toBe(true)
    expect(onThird.grabbed).toBe(true)
    expect(nonGrabbed.grabbed).toBe(false)

    // Pressing inside Desktop B's menu or submenu must NOT emit outsidePress (spares Main and Desktop C too).
    ;(menu.surfaceHost as unknown as FakeElement).dispatchEvent(new FakeEvent('pointerdown'))
    ;(submenu.surfaceHost as unknown as FakeElement).dispatchEvent(new FakeEvent('pointerdown'))
    expect(outsidePresses).toEqual([])

    // Pressing outside on Desktop B scopes strictly to Desktop B's grabbed connection 1 (never 2 or 4).
    const backdrop = side.doc.createElement('div')
    side.doc.body.append(backdrop)
    backdrop.dispatchEvent(new FakeEvent('pointerdown'))
    expect(outsidePresses).toEqual([{ document: side.asDoc, grabbed: [1], inside: [] }])

    sideAbort.abort()
    thirdAbort.abort()
  })

  test('adopts an open popup when its parent window moves between documents', () => {
    const sideAbort = new AbortController()
    popups.attachDocument(side.asHostRoot, SIDE_AREA, sideAbort.signal)

    const sideKey = surfaceKey(
      WIN_SIDE.connectionGen,
      WIN_SIDE.surfaceId,
      WIN_SIDE.surfaceIncarnation,
    )
    const menu = registerAndShow(MENU, WIN_SIDE, 100)
    expect(popups.overlayOf(side.asDoc)!.contains(menu.root)).toBe(true)

    // Move parent window to Main.
    docs.set(sideKey, main.asDoc)
    places.set(sideKey, {
      now: { x: 50, y: 60 },
      atRest: { x: 50, y: 60 },
      isShown: true,
      document: main.asDoc,
    })
    popups.repositionAll()

    expect(popups.overlayOf(main.asDoc)!.contains(menu.root)).toBe(true)
    expect(popups.overlayOf(side.asDoc)!.contains(menu.root)).toBe(false)
    expect(menu.root.style).toMatchObject({ left: '60px', top: '80px' })

    sideAbort.abort()
  })

  test('tears down secondary overlay on retirement and spares focused subtrees in dying WebKit documents', () => {
    const sideAbort = new AbortController()
    popups.attachDocument(side.asHostRoot, SIDE_AREA, sideAbort.signal)
    const menu = registerAndShow(MENU, WIN_SIDE, 100, true)
    const overlay = popups.overlayOf(side.asDoc)!

    // Simulate a focused node inside the dying document's overlay.
    const focused = side.doc.createElement('div')
    ;(menu.surfaceHost as unknown as FakeElement).append(focused)
    focused.focus()
    let blurred = false
    focused.blur = () => {
      blurred = true
    }

    sideAbort.abort()

    expect(popups.overlayOf(side.asDoc)).toBeUndefined()
    expect(side.doc.body.listenerCount('scroll')).toBe(0)
    expect(side.doc.body.listenerCount('pointerdown')).toBe(0)
    expect(blurred).toBe(false)
    // Overlay stays attached in the dying doc so WebKit never crashes removing a focused ancestor.
    expect(side.hostRoot.children).toContain(overlay as unknown as FakeElement)
    expect(retirements).toEqual([{ doc: side.asDoc, grabbed: [1] }])

    // Re-attaching a fresh secondary document without focus inside removes its overlay normally on abort.
    const third = makeOverlayDoc()
    const thirdAbort = new AbortController()
    popups.attachDocument(third.asHostRoot, SIDE_AREA, thirdAbort.signal)
    expect(third.hostRoot.children).toHaveLength(1)
    thirdAbort.abort()
    expect(third.hostRoot.children).toHaveLength(0)
    expect(third.doc.body.listenerCount('pointerdown')).toBe(0)
  })
})

interface HostMultiDocOptions {
  readonly placePoint?: { readonly x: number; readonly y: number }
  readonly onLayerDismissed?: (layerId: string) => void
  readonly rawWm?: boolean
}

function setupHostMultiDoc(options: HostMultiDocOptions = {}) {
  const page: unknown = Reflect.get(globalThis, 'document')
  if (!(page instanceof FakeDocument)) throw new Error('Expected FakeDocument')
  const mainDoc = page
  const container = mainDoc.createElement('div')
  const mainOverlay = mainDoc.createElement('main')
  mainDoc.body.append(container, mainOverlay)

  const side = makeOverlayDoc()
  const sideAbort = new AbortController()
  const sideResizeListeners = new Set<(area: Size) => void>()
  const desktopB: CompositorDesktop = {
    id: 'desktop-2',
    overlayRoot: side.asHostRoot,
    area: SIDE_AREA,
    lifetime: sideAbort.signal,
    onResize: (listener, signal) => {
      sideResizeListeners.add(listener)
      signal.addEventListener('abort', () => sideResizeListeners.delete(listener), { once: true })
    },
  }

  const { posted, worker, wayland, closeChannels } = createTestCompositorChannels()
  const mounts = new Map<string, HTMLElement>()
  const hostRef: { current: CompositorHost | null } = { current: null }
  const engine = new WmEngine(
    {
      configure() {},
      focusChanged() {},
      focusRefreshed() {},
      closeRequested() {},
      layerDismissed: (layer) => {
        options.onLayerDismissed?.(layer.id)
        hostRef.current?.handleLayerDismissed(layer)
      },
      arranged() {},
    },
    { clock: new ManualClock(), viewport: DEFAULT_VIEWPORT },
  )
  engine.run([{ kind: WmCommandKind.AttachOutput, id: 'desktop-2', viewport: DEFAULT_VIEWPORT }])

  const point = options.placePoint
  const layerElements = new LayerElements()
  const wm: CompositorWmPort = options.rawWm
    ? {
        run() {},
        registerMount() {},
        unregisterMount() {},
        registerLayerElement: (layerId, el, signal) => layerElements.register(layerId, el, signal),
        adopt: () => false,
        placeOf: () => null,
        observeDesktops: (listener) => listener(desktopB),
      }
    : {
        run: (commands: readonly WmCommand[]) => engine.run(commands),
        registerMount: (id, el) => {
          mounts.set(id, el)
        },
        unregisterMount: (id, el) => {
          if (mounts.get(id) === el) mounts.delete(id)
        },
        registerLayerElement: (layerId, el, signal) => layerElements.register(layerId, el, signal),
        adopt: () => false,
        placeOf: (id) => (point && mounts.has(id) ? { now: point, atRest: point } : null),
        observeDesktops: (listener) => listener(desktopB),
        outputOf: (windowId) => engine.get(windowId)?.output,
      }

  const host = new CompositorHost({
    container: container as unknown as HTMLElement,
    overlayRoot: mainOverlay as unknown as HTMLElement,
    wm,
    wayland,
    output: MAIN_AREA,
    createWorker: () => worker,
  })
  hostRef.current = host

  const receive = (data: WorkerOutMessage) =>
    worker.onmessage?.({ data } as MessageEvent<WorkerOutMessage>)

  return {
    mainDoc,
    mainOverlay,
    layerElements,
    side,
    sideAbort,
    posted,
    mounts,
    engine,
    host,
    receive,
    closeChannels,
  }
}

const flushTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function mapWindowOnSide(env: ReturnType<typeof setupHostMultiDoc>, adopt = false) {
  env.receive({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
  env.receive(commitOf(makeShmCommit(200, 150)))
  await flushTick()
  const parentMount = env.mounts.get('wl-1')! as unknown as FakeElement
  env.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 'wl-1', output: 'desktop-2' }])
  if (adopt) {
    env.side.doc.adoptNode(parentMount)
    env.side.doc.body.append(parentMount)
  } else {
    Object.assign(parentMount, { ownerDocument: env.side.asDoc })
  }
  return parentMount
}

function registerGrabbedPopup(env: ReturnType<typeof setupHostMultiDoc>, connectionGen = 1): void {
  env.receive({
    type: WorkerOutType.PopupRegistered,
    snapshot: {
      connectionGen,
      popupId: 50,
      popupIncarnation: 1,
      surfaceId: 51,
      surfaceIncarnation: 1,
      parentSurfaceId: 10,
      parentSurfaceIncarnation: 1,
      grabbed: true,
    },
  })
}

describe('CompositorHost multi-document popup & transient wiring', () => {
  installHostGlobals()

  test('routes secondary outside presses, retired grabs, and newly mapped transients via wm', async () => {
    const env = setupHostMultiDoc({ placePoint: { x: 320, y: 240 } })
    try {
      await mapWindowOnSide(env)
      registerGrabbedPopup(env)
      const sideOverlay = env.side.hostRoot.children[0]!
      expect(sideOverlay.className).toBe('wos-popup-layer')
      expect(sideOverlay.children).toHaveLength(1)

      const backdrop = env.side.doc.createElement('div')
      env.side.doc.body.append(backdrop)
      backdrop.dispatchEvent(new FakeEvent('pointerdown'))
      expect(env.posted.some((m) => m.type === WorkerInType.DismissPopups)).toBe(true)

      env.receive({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({
          toplevelId: 21,
          surfaceId: 12,
          parentToplevelId: 20,
        }),
      })
      env.receive(commitOf(makeShmCommit(120, 80, { surfaceId: 12 })))
      await flushTick()
      expect(env.engine.get('wl-2')?.output).toBe('desktop-2')

      const beforeRetire = env.posted.filter((m) => m.type === WorkerInType.DismissPopups).length
      env.sideAbort.abort()
      const afterRetire = env.posted.filter((m) => m.type === WorkerInType.DismissPopups).length
      expect(afterRetire).toBe(beforeRetire + 1)
      expect(env.engine.get('wl-1')?.output).toBe('desktop-2')
      expect(MAIN_OUTPUT).toBe('main')
    } finally {
      env.host.dispose()
      env.closeChannels()
    }
  })

  async function openConnections(
    env: ReturnType<typeof setupHostMultiDoc>,
    conns: readonly number[],
  ): Promise<void> {
    for (const conn of conns) {
      env.receive({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({ connectionGen: conn, toplevelId: 20, surfaceId: 10 }),
      })
      env.receive(commitOf(makeShmCommit(200, 150, { connectionGen: conn, surfaceId: 10 })))
    }
    await flushTick()
  }

  function openLauncherLayer(env: ReturnType<typeof setupHostMultiDoc>): void {
    env.engine.run([
      {
        kind: WmCommandKind.OpenLayer,
        layer: {
          id: 'launcher',
          kind: LayerKind.Launcher,
          parentId: null,
          connectionGen: null,
          holdsFocus: true,
          dismissOnEscape: true,
          dismissOnOutside: true,
        },
      },
    ])
  }

  test('routes secondary outside presses through LayerStack without dismissing other documents or lower chains', async () => {
    const dismissedLayers: string[] = []
    const env = setupHostMultiDoc({
      placePoint: { x: 100, y: 100 },
      onLayerDismissed: (id) => dismissedLayers.push(id),
    })

    try {
      await openConnections(env, [1, 2, 3])

      for (const id of ['wl-2', 'wl-3']) {
        env.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: id, output: 'desktop-2' }])
        Object.assign(env.mounts.get(id)!, { ownerDocument: env.side.asDoc })
      }

      for (const conn of [1, 2, 3]) registerGrabbedPopup(env, conn)
      openLauncherLayer(env)

      const sideOverlay = env.side.hostRoot.children[0]!
      const topSidePopup = sideOverlay.children[1]!
      topSidePopup.dispatchEvent(new FakeEvent('pointerdown'))
      expect(dismissedLayers).toEqual([])
      expect(env.posted.filter((m) => m.type === WorkerInType.DismissPopups)).toHaveLength(0)

      const backdrop = env.side.doc.createElement('div')
      env.side.doc.body.append(backdrop)
      const expectOutsideDismissal = (dismissed: string[], remaining: string[]): void => {
        backdrop.dispatchEvent(new FakeEvent('pointerdown'))
        expect(dismissedLayers).toEqual(dismissed)
        expect(env.engine.layers.map((l) => l.id)).toEqual(remaining)
      }

      expectOutsideDismissal(['popup-chain:3'], ['popup-chain:1', 'popup-chain:2', 'launcher'])

      for (const connectionGen of [3, 2]) {
        env.receive({ type: WorkerOutType.PopupUnmapped, connectionGen, popupId: 50 })
        expectOutsideDismissal(['popup-chain:3', 'popup-chain:2'], ['popup-chain:1', 'launcher'])
      }
    } finally {
      env.sideAbort.abort()
      env.host.dispose()
      env.closeChannels()
    }
  })

  test('Main LayerSensor scopes presses to Main layers when a secondary popup chain sits on top', async () => {
    const dismissedLayers: string[] = []
    const env = setupHostMultiDoc({
      placePoint: { x: 100, y: 100 },
      onLayerDismissed: (id) => dismissedLayers.push(id),
    })
    const mainSensorAbort = new AbortController()
    const launcherAbort = new AbortController()
    new LayerSensor(
      env.mainDoc as unknown as Document,
      env.engine,
      env.layerElements,
      mainSensorAbort.signal,
    )

    try {
      await openConnections(env, [1, 2])

      // Keep wl-1 on Main and move wl-2 to Desktop B.
      const sideMount = env.mounts.get('wl-2')! as unknown as FakeElement
      env.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 'wl-2', output: 'desktop-2' }])
      env.side.doc.adoptNode(sideMount)
      env.side.doc.body.append(sideMount)

      // Stack bottom-to-top: launcher (Main) -> popup-chain:1 (Main) -> popup-chain:2 (Side).
      const launcherEl = env.mainDoc.createElement('div')
      env.mainDoc.body.append(launcherEl)
      env.layerElements.register(
        'launcher',
        launcherEl as unknown as HTMLElement,
        launcherAbort.signal,
      )
      openLauncherLayer(env)
      registerGrabbedPopup(env, 1)
      registerGrabbedPopup(env, 2)
      expect(env.engine.layers.map((l) => l.id)).toEqual([
        'launcher',
        'popup-chain:1',
        'popup-chain:2',
      ])

      // Pressing inside Main's popup must dismiss neither Main's nor Desktop B's chain.
      const mainOverlay = env.mainOverlay.children.find((el) => el.className === 'wos-popup-layer')!
      const mainPopupRoot = mainOverlay.children[0]!
      mainPopupRoot.dispatchEvent(new FakeEvent('pointerdown'))
      expect(dismissedLayers).toEqual([])
      expect(env.posted.filter((m) => m.type === WorkerInType.DismissPopups)).toHaveLength(0)

      // Main backdrop presses dismiss Main layers in LayerStack order while sparing Desktop B.
      const mainBackdrop = env.mainDoc.createElement('div')
      env.mainDoc.body.append(mainBackdrop)
      const steps: Array<[string[], string[]]> = [
        [['popup-chain:1'], ['launcher', 'popup-chain:2']],
        [['popup-chain:1', 'launcher'], ['popup-chain:2']],
        [['popup-chain:1', 'launcher'], ['popup-chain:2']],
      ]
      for (const [dismissed, remaining] of steps) {
        mainBackdrop.dispatchEvent(new FakeEvent('pointerdown'))
        expect(dismissedLayers).toEqual(dismissed)
        expect(env.engine.layers.map((l) => l.id)).toEqual(remaining)
      }
    } finally {
      launcherAbort.abort()
      mainSensorAbort.abort()
      env.sideAbort.abort()
      env.host.dispose()
      env.closeChannels()
    }
  })

  test('falls back newly mapped transients to Main during Phase 1->2 retirement gap and dead parent document', async () => {
    const env = setupHostMultiDoc()

    try {
      env.receive({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      env.receive(commitOf(makeShmCommit(200, 150)))
      await flushTick()
      env.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 'wl-1', output: 'desktop-2' }])
      Object.assign(env.mounts.get('wl-1')!, { ownerDocument: env.side.asDoc })

      env.sideAbort.abort()
      expect(env.engine.get('wl-1')?.output).toBe('desktop-2')

      env.receive({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({ toplevelId: 21, surfaceId: 12, parentToplevelId: 20 }),
      })
      env.receive(commitOf(makeShmCommit(120, 80, { surfaceId: 12 })))
      await flushTick()
      expect(env.engine.get('wl-2')?.output).toBe(MAIN_OUTPUT)
      expect(env.mounts.get('wl-2')?.ownerDocument).toBe(env.mainDoc as unknown as Document)

      env.engine.run([{ kind: WmCommandKind.DetachOutput, id: 'desktop-2' }])
      expect(env.engine.get('wl-1')?.output).toBe(MAIN_OUTPUT)
      expect(env.mounts.get('wl-1')?.ownerDocument).toBe(env.side.asDoc)

      env.receive({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({ toplevelId: 22, surfaceId: 13, parentToplevelId: 20 }),
      })
      env.receive(commitOf(makeShmCommit(100, 60, { surfaceId: 13 })))
      await flushTick()
      expect(env.engine.get('wl-3')?.output).toBe(MAIN_OUTPUT)
      expect(env.mounts.get('wl-3')?.ownerDocument).toBe(env.mainDoc as unknown as Document)
    } finally {
      env.host.dispose()
      env.closeChannels()
    }
  })

  test('CompositorHost.dispose removes live secondary overlays even when focused inside', () => {
    const env = setupHostMultiDoc({ rawWm: true })
    try {
      const overlay = env.side.hostRoot.children[0]!
      const focused = env.side.doc.createElement('div')
      overlay.append(focused)
      focused.focus()
      expect(env.side.doc.activeElement).toBe(focused)

      env.host.dispose()
      expect(env.side.hostRoot.children).toHaveLength(0)
    } finally {
      env.sideAbort.abort()
      env.closeChannels()
    }
  })

  for (const retireOrder of ['abort-first', 'pagehide-first'] as const) {
    test(`retiring a secondary desktop (${retireOrder}) tears down IME, keyboard, and popups once without blurring focused DOM`, async () => {
      const env = setupHostMultiDoc({ placePoint: { x: 100, y: 100 } })
      try {
        await mapWindowOnSide(env, true)

        env.host.handleWindowFocusChanged('wl-1')
        env.receive({
          type: WorkerOutType.TextInputState,
          event: {
            connectionGen: 1,
            surfaceId: 10,
            enabled: true,
            cursorRect: { x: 10, y: 10, width: 1, height: 18 },
          },
          surfaceIncarnation: 1,
          focusGen: 1,
        })
        const ime = env.side.doc.activeElement
        expect(ime?.className).toBe('wos-ime-input')
        expect(env.host.ownsImeField('wl-1', ime as unknown as EventTarget)).toBe(true)

        let blurred = false
        ime!.blur = () => {
          blurred = true
        }

        registerGrabbedPopup(env)

        const countOf = (type: string) => env.posted.filter((msg) => msg.type === type).length
        const leavesBefore = countOf(WorkerInType.KeyboardLeave)
        const dismissBefore = countOf(WorkerInType.DismissPopups)

        if (retireOrder === 'abort-first') {
          env.sideAbort.abort()
          env.side.doc.defaultView.dispatchEvent(new FakeEvent('pagehide'))
        } else {
          env.side.doc.defaultView.dispatchEvent(new FakeEvent('pagehide'))
          // Even before desktop.lifetime aborts, newly mapped transients must fall back to Main.
          env.receive({
            type: WorkerOutType.ToplevelRegistered,
            registration: makeRegistration({ toplevelId: 21, surfaceId: 12, parentToplevelId: 20 }),
          })
          env.receive(commitOf(makeShmCommit(100, 60, { surfaceId: 12 })))
          await flushTick()
          expect(env.engine.get('wl-2')?.output).toBe(MAIN_OUTPUT)
          env.sideAbort.abort()
        }

        expect(blurred).toBe(false)
        expect(ime!.isConnected).toBe(true)
        expect(env.host.ownsImeField('wl-1', ime as unknown as EventTarget)).toBe(false)
        expect(countOf(WorkerInType.KeyboardLeave)).toBe(leavesBefore + 1)
        expect(countOf(WorkerInType.DismissPopups)).toBe(dismissBefore + 1)
      } finally {
        env.sideAbort.abort()
        env.host.dispose()
        env.closeChannels()
      }
    })
  }
})
