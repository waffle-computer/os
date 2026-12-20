import { describe, expect, test } from 'bun:test'
import { CompositorHost } from '../../../src/compositor/host'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import { ShellWm } from '../../../src/ui/shell/wm'
import { WaylandTransfers } from '../../../src/ui/wayland-transfer'
import { MAIN_OUTPUT, ShellMode, type WmParts } from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeDocument, FakeEvent, type FakeElement } from '../wm/fake-dom'
import { keyEvent, System } from '../wm/keyboards'
import {
  commitOf,
  installHostGlobals,
  makeRegistration,
  makeShmCommit,
} from '../compositor/host-harness'
import { createTestCompositorChannels } from '../compositor/multi-output-helpers'
import {
  createSecondaryDesktop,
  nextMacrotask,
  stubDesktopWindowApis,
} from './desktop-test-helpers'

function trackBlur(target: FakeElement): { readonly blurred: () => boolean } {
  let didBlur = false
  target.blur = () => {
    didBlur = true
  }
  return { blurred: () => didBlur }
}

function setupTransferEnv() {
  const page: unknown = Reflect.get(globalThis, 'document')
  if (!(page instanceof FakeDocument)) throw new Error('Expected FakeDocument')
  const mainDoc = page
  stubDesktopWindowApis(mainDoc)
  Object.assign(mainDoc.defaultView, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  })
  const prevResizeObserver = Reflect.get(globalThis, 'ResizeObserver')
  Reflect.set(globalThis, 'ResizeObserver', Reflect.get(mainDoc.defaultView, 'ResizeObserver'))
  const mainStage = mainDoc.createElement('div')
  const mainOverlay = mainDoc.createElement('main')
  mainDoc.body.append(mainStage, mainOverlay)
  const mainAbort = new AbortController()
  const noop = () => {}
  const wm = new ShellWm(
    mainStage as unknown as HTMLElement,
    ShellMode.Desktop,
    {
      configure: noop,
      focusChanged: noop,
      focusRefreshed: noop,
      closeRequested: noop,
      layerDismissed: noop,
      layoutApplied: noop,
      windowHeld: noop,
      newTerminal: noop,
      outputDrop: noop,
      toggleConsole: noop,
      canTransfer: () => false,
      toggleOverview: () => false,
      keyboard: () => null,
    },
    mainAbort.signal,
  )
  const parts: WmParts = {
    ...defaultWindowParts,
    footer: { height: () => 0, picture: () => null, cover() {} },
  }
  wm.present(parts, mainAbort.signal)

  const { display, posted, worker, wayland, closeChannels } = createTestCompositorChannels()
  const compositor = new CompositorHost({
    container: mainStage as unknown as HTMLElement,
    overlayRoot: mainOverlay as unknown as HTMLElement,
    wm: wm.compositorPort,
    wayland,
    platform: System.Linux,
    createWorker: () => worker,
  })
  const transfers = new WaylandTransfers(wm, () => compositor)

  const receive = (data: WorkerOutMessage) =>
    worker.onmessage?.({ data } as MessageEvent<WorkerOutMessage>)
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  const openWindow = async (surfaceId = 10, toplevelId = 20) => {
    receive({
      type: WorkerOutType.ToplevelRegistered,
      registration: makeRegistration({ surfaceId, toplevelId }),
    })
    receive(commitOf(makeShmCommit(240, 180, { surfaceId })))
    await flush()
    wm.engine.frame.flush()
    const id = `wl-${toplevelId - 19}`
    compositor.handleWindowFocusChanged(wm.engine.focusedId, true)
    return wm.views.mountOf(id)! as unknown as FakeElement
  }
  const attachSecondary = () => {
    const secondary = createSecondaryDesktop(mainDoc)
    const attached = wm.attachDesktop(secondary.child)
    return { secondary, id: attached.output.id }
  }
  const dispose = () => {
    mainAbort.abort()
    compositor.dispose()
    closeChannels()
    if (prevResizeObserver === undefined) Reflect.deleteProperty(globalThis, 'ResizeObserver')
    else Reflect.set(globalThis, 'ResizeObserver', prevResizeObserver)
  }

  const expectActiveOnMain = (mount: FakeElement, id = 'wl-1') => {
    expect(wm.engine.get(id)?.output).toBe(MAIN_OUTPUT)
    expect(wm.views.mountOf(id)).toBe(mount as unknown as HTMLElement)
    expect(mount.ownerDocument).toBe(mainDoc)
    expect(compositor.focusedWindowId).toBe(id)
    expect(compositor.acceptsInput(mount as unknown as EventTarget)).toBe(true)
  }

  return {
    mainDoc,
    wm,
    compositor,
    display,
    posted,
    transfers,
    receive,
    openWindow,
    flush,
    attachSecondary,
    expectActiveOnMain,
    dispose,
  }
}

describe('WaylandTransfers cross-desktop move and abrupt retirement recovery', () => {
  installHostGlobals()

  test('moves a Wayland window A -> B -> A and automatically recovers to Main on abrupt B close', async () => {
    const env = setupTransferEnv()
    try {
      const mount = await env.openWindow()
      const { secondary, id: sideId } = env.attachSecondary()
      const initialCanvas = env.display.canvases.get(1)! as unknown as FakeElement
      expect(mount.ownerDocument).toBe(env.mainDoc)
      expect(initialCanvas.ownerDocument).toBe(env.mainDoc)

      // Move A -> B.
      expect(await env.transfers.move('wl-1', sideId)).toBe(true)
      expect(env.wm.engine.get('wl-1')?.output).toBe(sideId)
      expect(mount.ownerDocument).toBe(secondary.doc)
      expect(secondary.stage.contains(mount)).toBe(true)
      const canvasB = env.display.canvases.get(1)! as unknown as FakeElement
      expect(canvasB).not.toBe(initialCanvas)
      expect(canvasB.ownerDocument).toBe(secondary.doc)
      expect(initialCanvas.ownerDocument).toBe(env.mainDoc)

      // Move B -> A.
      expect(await env.transfers.move('wl-1', MAIN_OUTPUT)).toBe(true)
      expect(env.wm.engine.get('wl-1')?.output).toBe(MAIN_OUTPUT)
      expect(mount.ownerDocument).toBe(env.mainDoc)
      const canvasA2 = env.display.canvases.get(1)! as unknown as FakeElement
      expect(canvasA2.ownerDocument).toBe(env.mainDoc)

      // Move back to B, focus mount, then abruptly close B -> no blur in Phase 1, auto-recover to Main in Phase 2.
      expect(await env.transfers.move('wl-1', sideId)).toBe(true)
      const canvasB2 = env.display.canvases.get(1)! as unknown as FakeElement
      mount.focus()
      const blur = trackBlur(mount)

      secondary.close()
      expect(blur.blurred()).toBe(false)
      expect(mount.isConnected).toBe(true)

      await nextMacrotask()
      await env.flush()

      expect(env.wm.engine.get('wl-1')?.output).toBe(MAIN_OUTPUT)
      expect(env.wm.views.mountOf('wl-1')).toBe(mount as unknown as HTMLElement)
      expect(mount.ownerDocument).toBe(env.mainDoc)
      const recoveredCanvas = env.display.canvases.get(1)! as unknown as FakeElement
      expect(recoveredCanvas).not.toBe(canvasB2)
      expect(recoveredCanvas.ownerDocument).toBe(env.mainDoc)
      expect(recoveredCanvas.dataset.surface).toBe('10')
      expect(canvasB2.ownerDocument).toBe(secondary.doc)
    } finally {
      env.dispose()
    }
  })

  test('rolls back mount and reactivates keyboard and IME input when target closes mid-move', async () => {
    const env = setupTransferEnv()
    try {
      const mount = await env.openWindow()
      const { secondary, id: sideId } = env.attachSecondary()
      expect(env.compositor.focusedWindowId).toBe('wl-1')
      expect(env.compositor.acceptsInput(mount as unknown as EventTarget)).toBe(true)

      env.display.holdRebind = true
      const moving = env.transfers.move('wl-1', sideId)
      expect(env.display.inFlightRebinds).toBe(1)

      // Close B before the rebind replies, then fail the pending rebind so rollback settles on A.
      secondary.close()
      env.display.holdRebind = false
      env.display.failRebinds(new Error('Target closed'))

      expect(await moving).toBe(false)
      expect(mount.ownerDocument).toBe(env.mainDoc)
      expect(env.wm.views.mountOf('wl-1')).toBe(mount as unknown as HTMLElement)
      expect(env.wm.engine.get('wl-1')?.output).toBe(MAIN_OUTPUT)
      expect(env.compositor.focusedWindowId).toBe('wl-1')
      expect(env.compositor.acceptsInput(mount as unknown as EventTarget)).toBe(true)

      // Real keyboard delivery works on Main after rollback.
      const enters = env.posted.filter((msg) => msg.type === WorkerInType.KeyboardEnter)
      const focusGen = enters.at(-1)?.focusGen
      expect(focusGen).toBeDefined()
      env.posted.length = 0
      env.compositor.handleKeyDown(keyEvent(System.Linux, 'KeyA', 'a', {}) as KeyboardEvent)
      expect(env.posted.map((msg) => msg.type)).toContain(WorkerInType.KeyboardKey)
      await env.flush()

      // Real IME delivery works on Main after rollback.
      env.receive({
        type: WorkerOutType.TextInputState,
        surfaceIncarnation: 1,
        focusGen: focusGen!,
        event: {
          connectionGen: 1,
          surfaceId: 10,
          enabled: true,
          cursorRect: { x: 0, y: 0, width: 1, height: 16 },
        },
      })
      const imeField = env.mainDoc.activeElement!
      expect(imeField.tagName).toBe('TEXTAREA')
      expect(env.compositor.ownsImeField('wl-1', imeField as unknown as EventTarget)).toBe(true)
      expect(env.compositor.acceptsInput(imeField as unknown as EventTarget)).toBe(true)
      env.posted.length = 0
      imeField.value = 'hi'
      imeField.dispatchEvent(new FakeEvent('input'))
      expect(env.posted).toContainEqual(
        expect.objectContaining({
          type: WorkerInType.TextInputCommit,
          commit: expect.objectContaining({ commitText: 'hi' }),
        }),
      )
    } finally {
      env.dispose()
    }
  })

  test('recovers surviving root on Main when a child subsurface retires mid-retirement', async () => {
    const env = setupTransferEnv()
    try {
      env.receive({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      env.receive(commitOf(makeShmCommit(60, 40, { surfaceId: 11 })))
      env.receive(
        commitOf(
          makeShmCommit(240, 180, {
            surfaceId: 10,
            subsurfacesAbove: [{ surfaceId: 11, incarnation: 1, link: 1, x: 8, y: 8 }],
          }),
        ),
      )
      await env.flush()
      env.wm.engine.frame.flush()
      const mount = env.wm.views.mountOf('wl-1')! as unknown as FakeElement
      const { secondary, id: sideId } = env.attachSecondary()
      expect(await env.transfers.move('wl-1', sideId)).toBe(true)

      env.display.holdRebind = true
      secondary.close()
      await nextMacrotask()
      expect(env.display.inFlightRebinds).toBe(2)

      env.receive({
        type: WorkerOutType.SurfaceRetired,
        connectionGen: 1,
        surfaceId: 11,
        surfaceIncarnation: 1,
      })
      env.display.settleRebinds()
      await env.flush()
      env.expectActiveOnMain(mount)
    } finally {
      env.dispose()
    }
  })

  test('keeps a recoverable Main mount if Main rebindSink rejects during retirement, while cancelling if toplevel closes', async () => {
    const env = setupTransferEnv()
    try {
      const mount1 = await env.openWindow(10, 20)
      const mount2 = await env.openWindow(12, 21)
      const { secondary, id: sideId } = env.attachSecondary()
      expect(await env.transfers.move('wl-1', sideId)).toBe(true)
      expect(await env.transfers.move('wl-2', sideId)).toBe(true)

      env.display.holdRebind = true
      secondary.close()
      await nextMacrotask()
      expect(env.display.inFlightRebinds).toBe(2)

      // Reject wl-1's Main rebind; close wl-2's toplevel completely mid-recovery.
      env.display.failRebinds(new Error('Transient Main context loss'), 1)
      env.receive({ type: WorkerOutType.ToplevelUnmapped, connectionGen: 1, toplevelId: 21 })
      env.display.settleRebinds()
      await env.flush()

      // wl-2 closed completely: recovery cancelled, no mount left behind.
      expect(env.wm.engine.get('wl-2')).toBeUndefined()
      expect(env.wm.views.mountOf('wl-2')).toBeUndefined()
      expect(mount2.parentElement).toBeNull()

      // wl-1 survived: mount stays registered on Main, accepts next same-size frame, and can move again.
      expect(env.wm.engine.get('wl-1')?.output).toBe(MAIN_OUTPUT)
      expect(env.wm.views.mountOf('wl-1')).toBe(mount1 as unknown as HTMLElement)
      expect(mount1.ownerDocument).toBe(env.mainDoc)

      env.display.holdRebind = false
      env.receive(commitOf(makeShmCommit(240, 180, { surfaceId: 10 })))
      await env.flush()
      const recoveredCanvas = mount1.children.find((el) => el.tagName === 'CANVAS')!
      expect(recoveredCanvas).toBeDefined()
      expect(recoveredCanvas.ownerDocument).toBe(env.mainDoc)

      const { id: thirdId } = env.attachSecondary()
      expect(await env.transfers.move('wl-1', thirdId)).toBe(true)
      expect(env.wm.engine.get('wl-1')?.output).toBe(thirdId)
    } finally {
      env.dispose()
    }
  })

  test('falls back cleanly to Main when source output closes during an in-flight failed move', async () => {
    const env = setupTransferEnv()
    try {
      const mount = await env.openWindow()
      const { secondary: desktopB, id: idB } = env.attachSecondary()
      const { id: idC } = env.attachSecondary()
      expect(await env.transfers.move('wl-1', idB)).toBe(true)

      // Start B -> C move (unregisters mount on B), then close source B and fail C's rebind.
      env.display.holdRebind = true
      const moving = env.transfers.move('wl-1', idC)
      expect(env.display.inFlightRebinds).toBe(1)
      expect(env.wm.views.mountOf('wl-1')).toBeUndefined()

      desktopB.close()
      env.display.failRebinds(new Error('Target C rejected'), 1)
      expect(await moving).toBe(false)

      // Phase 2 retirement of B must recover wl-1 cleanly to Main despite the unregistered mount.
      env.display.holdRebind = false
      await nextMacrotask()
      await env.flush()
      env.expectActiveOnMain(mount)
      const mainCanvas = mount.children.find((el) => el.tagName === 'CANVAS')!
      expect(mainCanvas).toBeDefined()
      expect(mainCanvas.ownerDocument).toBe(env.mainDoc)
    } finally {
      env.dispose()
    }
  })
})
