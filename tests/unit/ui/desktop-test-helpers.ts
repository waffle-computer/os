import {
  PlacementKind,
  Uncertainty,
  type SecondaryDesktopDocument,
} from '../../../src/ui/desktop-document'
import { DEFAULT_VIEWPORT } from '../../../src/wm'
import { FakeDocument, type FakeElement } from '../wm/fake-dom'

export function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => {
    const ch = new MessageChannel()
    ch.port1.onmessage = () => {
      ch.port1.close()
      ch.port2.close()
      resolve()
    }
    ch.port2.postMessage(null)
  })
}

export function stubDesktopWindowApis(doc: FakeDocument): void {
  class FakeResizeObserver {
    observe() {}
    disconnect() {}
  }
  const origGetStyle = doc.defaultView.getComputedStyle.bind(doc.defaultView)
  Object.assign(doc.defaultView, {
    innerWidth: DEFAULT_VIEWPORT.width,
    innerHeight: DEFAULT_VIEWPORT.height,
    devicePixelRatio: 1,
    ResizeObserver: FakeResizeObserver,
    focus() {},
    requestAnimationFrame(cb: () => void) {
      cb()
      return 1
    },
    cancelAnimationFrame() {},
    performance: { now: () => 1000 },
    screen: { width: 1280, height: 720, availWidth: 1280, availHeight: 720 },
    document: doc,
    closed: false,
    getComputedStyle(el: FakeElement) {
      return {
        ...origGetStyle(el),
        paddingTop: '0px',
        paddingRight: '0px',
        paddingBottom: '0px',
        paddingLeft: '0px',
      }
    },
  })
}

export function createSecondaryDesktop(parentDoc: FakeDocument) {
  const doc = new FakeDocument()
  stubDesktopWindowApis(doc)
  Object.assign(doc.defaultView, { opener: parentDoc.defaultView })
  const mainEl = doc.createElement('main')
  const controls = doc.createElement('div')
  const stage = doc.createElement('div')
  mainEl.append(controls, stage)
  doc.body.append(mainEl)
  const owner = new AbortController()
  const child: SecondaryDesktopDocument = {
    document: doc as unknown as Document,
    stage: stage as unknown as HTMLElement,
    controls: controls as unknown as HTMLElement,
    lifetime: owner.signal,
    read: () =>
      owner.signal.aborted
        ? undefined
        : {
            lifetime: owner.signal,
            revision: 1,
            layoutWidth: DEFAULT_VIEWPORT.width,
            layoutHeight: DEFAULT_VIEWPORT.height,
            backingDpr: 1,
            visual: {
              left: 0,
              top: 0,
              width: DEFAULT_VIEWPORT.width,
              height: DEFAULT_VIEWPORT.height,
              scale: 1,
            },
            placement: { kind: PlacementKind.Uncertain, reason: Uncertainty.Unmeasured },
          },
    subscribe() {},
  }
  return { doc, stage, child, close: () => owner.abort() }
}
