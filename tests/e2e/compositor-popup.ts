import type { WorkerPort } from '../../src/compositor/host'
import { WlPointerButtonState } from '../../src/compositor/protocol/enums'
import { RuntimeCompositorHost } from '../../src/compositor/tree/runtime-host'
import {
  PixelFormatName,
  WorkerInType,
  WorkerOutType,
  type WorkerOutMessage,
} from '../../src/compositor/worker-protocol'
import '../../src/ui/desktop.css'
import { ShellWm } from '../../src/ui/shell/wm'
import { DEFAULT_WINDOW_STATE, NO_CONFIGURE } from '../../src/wm'
import { defaultWindowParts } from '../../src/wm/defaults'
import { FakeDisplay } from '../unit/compositor/fake-display'

const windowSurface = { connectionGen: 1, surfaceIncarnation: 1, surfaceId: 10 }
const menu = { ...windowSurface, surfaceId: 11 }
const noop = () => {}

function frame(surface: typeof windowSurface, width: number, height: number): WorkerOutMessage {
  return {
    type: WorkerOutType.SurfaceCommit,
    commitId: surface.surfaceId,
    payload: {
      ...surface,
      commitSeq: 1,
      logicalWidth: width,
      logicalHeight: height,
      bufferWidth: width,
      bufferHeight: height,
      format: PixelFormatName.Xrgb8888,
      pixels: new ArrayBuffer(width * height * 4),
      packedRects: [],
      fullFrame: true,
      frameMissing: false,
      unmapped: false,
      inputRegion: null,
      subsurfacesBelow: [],
      subsurfacesAbove: [],
      windowGeometry: null,
      answers: NO_CONFIGURE,
      popupGeometry: surface.surfaceId === menu.surfaceId ? { x: 32, y: 32, width, height } : null,
      hasFrameCallbacks: false,
    },
  }
}

// Only the worker and display are stand-ins. The host maps both surfaces and routes input.
export function mount() {
  const stage = document.createElement('div')
  stage.style.cssText = 'position:absolute;inset:0'
  document.body.append(stage)
  const lifetime = new AbortController()
  const wm: ShellWm = new ShellWm(
    stage,
    {
      configure: noop,
      focusChanged: noop,
      focusRefreshed: noop,
      closeRequested: noop,
      layerDismissed: noop,
      layoutApplied: () => host.handleLayoutReported(),
      windowHeld: noop,
      newTerminal: noop,
      outputDrop: noop,
      canTransfer: () => false,
      toggleOverview: () => false,
      keyboard: () => null,
    },
    lifetime.signal,
  )
  const pressed: number[] = []
  const worker: WorkerPort = {
    onerror: null,
    onmessage: null,
    postMessage(message) {
      if (
        message.type === WorkerInType.PointerButton &&
        message.state === WlPointerButtonState.Pressed
      )
        pressed.push(message.surfaceId)
    },
    terminate: noop,
  }
  const listener = new MessageChannel()
  const reads = new MessageChannel()
  const display = new FakeDisplay()
  const host = new RuntimeCompositorHost({
    container: stage,
    wm: wm.compositorPort,
    createWorker: () => worker,
    wayland: {
      listenerPort: listener.port1,
      readRectsPort: reads.port1,
      openDisplay: async () => display,
      createKeymap: async () => 'keymap',
      onGpuClientOpen: () => noop,
      async close() {},
    },
  })
  wm.present(
    {
      ...defaultWindowParts,
      footer: { height: () => 0, picture: () => null, cover: noop },
    },
    lifetime.signal,
  )
  const send = (data: WorkerOutMessage) => worker.onmessage!(new MessageEvent('message', { data }))
  send({
    type: WorkerOutType.ToplevelRegistered,
    registration: {
      ...windowSurface,
      toplevelId: 20,
      toplevelIncarnation: 1,
      title: 'Window',
      appId: 'test',
      parentToplevelId: null,
      minWidth: 0,
      minHeight: 0,
      maxWidth: 0,
      maxHeight: 0,
      requested: DEFAULT_WINDOW_STATE,
      stateReply: false,
    },
  })
  send(frame(windowSurface, 320, 240))
  return {
    openMenu() {
      send({
        type: WorkerOutType.PopupRegistered,
        snapshot: {
          ...menu,
          popupId: 21,
          popupIncarnation: 1,
          parentSurfaceId: windowSurface.surfaceId,
          parentSurfaceIncarnation: windowSurface.surfaceIncarnation,
          grabbed: false,
        },
      })
      send(frame(menu, 120, 80))
      return menu.surfaceId
    },
    pressed,
    dispose() {
      host.dispose()
      lifetime.abort()
      for (const channel of [listener, reads]) {
        channel.port1.close()
        channel.port2.close()
      }
      stage.remove()
    },
  }
}
