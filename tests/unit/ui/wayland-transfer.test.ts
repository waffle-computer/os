import { describe, expect, test } from 'bun:test'
import { CompositorHost } from '../../../src/compositor/host'
import { WorkerOutType, type WorkerOutMessage } from '../../../src/compositor/worker-protocol'
import { ShellWm } from '../../../src/ui/shell/wm'
import { WaylandTransfers } from '../../../src/ui/wayland-transfer'
import { MAIN_OUTPUT, ShellMode, WmCommandKind, type WmParts } from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeDocument, type FakeElement } from '../wm/fake-dom'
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

  const { display, worker, wayland, closeChannels } = createTestCompositorChannels()
  const compositor = new CompositorHost({
    container: mainStage as unknown as HTMLElement,
    overlayRoot: mainOverlay as unknown as HTMLElement,
    wm: wm.compositorPort,
    wayland,
    createWorker: () => worker,
  })
  const transfers = new WaylandTransfers(wm, () => compositor)

  const receive = (data: WorkerOutMessage) =>
    worker.onmessage?.({ data } as MessageEvent<WorkerOutMessage>)
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  const openWindow = async () => {
    receive({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
    receive(commitOf(makeShmCommit(240, 180)))
    await flush()
    wm.engine.frame.flush()
    return wm.views.mountOf('wl-1')! as unknown as FakeElement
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

  return { mainDoc, wm, display, transfers, openWindow, flush, attachSecondary, dispose }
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
      let blurred = false
      mount.blur = () => {
        blurred = true
      }

      const expectOnMain = () => {
        expect(env.wm.engine.get('wl-1')?.output).toBe(MAIN_OUTPUT)
        expect(env.wm.views.mountOf('wl-1')).toBe(mount as unknown as HTMLElement)
        expect(mount.ownerDocument).toBe(env.mainDoc)
      }

      secondary.close()
      expect(blurred).toBe(false)
      expect(mount.isConnected).toBe(true)

      await nextMacrotask()
      await env.flush()

      expectOnMain()
      const recoveredCanvas = env.display.canvases.get(1)! as unknown as FakeElement
      expect(recoveredCanvas).not.toBe(canvasB2)
      expect(recoveredCanvas.ownerDocument).toBe(env.mainDoc)
      expect(recoveredCanvas.dataset.surface).toBe('10')
      expect(canvasB2.ownerDocument).toBe(secondary.doc)
    } finally {
      env.dispose()
    }
  })

  test('rolls back mount to source output if rebindSink fails on target desktop', async () => {
    const env = setupTransferEnv()
    try {
      const mount = await env.openWindow()
      const { id: sideId } = env.attachSecondary()

      env.display.holdRebind = true
      const moving = env.transfers.move('wl-1', sideId)
      expect(env.display.inFlightRebinds).toBe(1)
      env.display.holdRebind = false
      env.display.failRebinds(new Error('Target rejected sink'))

      expect(await moving).toBe(false)
      expect(mount.ownerDocument).toBe(env.mainDoc)
      expect(env.wm.views.mountOf('wl-1')).toBe(mount as unknown as HTMLElement)
      expect(env.wm.engine.get('wl-1')?.output).toBe(MAIN_OUTPUT)
      expect(env.wm.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-1' }])).toBeUndefined()
    } finally {
      env.dispose()
    }
  })
})
