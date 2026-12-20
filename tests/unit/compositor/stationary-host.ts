import { afterEach, beforeEach } from 'bun:test'
import { preloadStationaryHost } from '../../../src/compositor/host'
import { DEFAULT_VIEWPORT, MAIN_OUTPUT, WmCommandKind, WmViews } from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { WorkerInType, type WorkerInMessage } from '../../../src/compositor/worker-protocol'
import type { SurfaceDestination } from '../../../src/compositor/tree/relocate'
import { FakeDocument, FakeEvent, type FakeElement } from '../wm/fake-dom'
import { ManualClock } from '../wm/harness'
import { createHostHarness, installHostGlobals, type HostHarness } from './host-harness'
import { StationaryDisplay } from './stationary-display'

interface Proof {
  arm(): void
  release(): void
  move(side: string): Promise<boolean>
  read(): {
    active: number
    held: boolean
    images: number
    roots: number
    retiredCount: number
    events: { op: string; commitId: number }[]
  }
}

const page = globalThis as typeof globalThis & {
  __stationary?: Proof
  __stationaryEnabled?: boolean
}

await preloadStationaryHost()

/** Supply the measurements a browser would give the stock frame and its client body. */
function layout(layer: FakeElement) {
  layer.getBoundingClientRect = () => ({ ...DEFAULT_VIEWPORT, left: 0, top: 0 })
  const insertBefore = layer.insertBefore.bind(layer)
  layer.insertBefore = (frame, next) => {
    insertBefore(frame, next)
    const body = frame.findFirst((el) => el.classList.contains('wos-win-body'))
    if (body) body.getBoundingClientRect = () => clientArea(frame)
  }
}

function clientArea(frame: FakeElement) {
  const [left, y] = frame.style.translate!.split(' ').map(Number.parseFloat)
  const titleHeight = Number.parseFloat(frame.style.getPropertyValue('--wos-title-height'))
  const width = Number.parseFloat(frame.style.width!)
  const height = Number.parseFloat(frame.style.height!) - titleHeight
  return { left: left!, top: y! + titleHeight, width, height }
}

export function installStationary() {
  let previous: typeof page.__stationary
  let enabled: typeof page.__stationaryEnabled
  let h: StationaryHost
  afterEach(() => {
    h.dispose()
    if (previous === undefined) delete page.__stationary
    else page.__stationary = previous
    if (enabled === undefined) delete page.__stationaryEnabled
    else page.__stationaryEnabled = enabled
  })
  const frames = installHostGlobals()
  beforeEach(() => {
    previous = page.__stationary
    enabled = page.__stationaryEnabled
    page.__stationaryEnabled = true
    h = new StationaryHost(frames)
  })
  return () => h
}

class StationaryHost {
  readonly display = new StationaryDisplay()
  readonly presentation = new AbortController()
  readonly #attachment = new AbortController()
  readonly #secondaryAbort = new AbortController()
  readonly replies: WorkerInMessage[] = []
  readonly focuses: (string | null)[] = []
  readonly frames: ManualClock
  readonly h: HostHarness
  readonly views: WmViews
  readonly proof: Proof
  readonly mainStage: HTMLElement
  secondary?: SurfaceDestination
  onReply?: (message: WorkerInMessage) => void

  constructor(frames: ManualClock) {
    this.frames = frames
    this.h = createHostHarness(
      { openDisplay: async () => this.display },
      {
        wm: {
          presentationSignal: () => this.presentation.signal,
          output: (secondary) =>
            secondary
              ? this.secondary
              : {
                  id: MAIN_OUTPUT,
                  stage: this.mainStage,
                  lifetime: this.#attachment.signal,
                  current: () => !this.#attachment.signal.aborted && this.mainStage.isConnected,
                },
          registered: (id, mount) => this.views.registered(id, mount),
          reserveCold: (command, mount) => this.views.reserveCold(command, mount),
          reserveMove: (id, source, output, target, refuse) =>
            this.views.reserveMove(id, source, output, target, refuse),
          unregisterMount: (id, mount) => this.views.unregisterMount(id, mount),
          placeOf: (id) => this.views.placeOf(id),
        },
        onFocusChanged: (id) => {
          this.focuses.push(id)
          this.h.engine.frame.flush()
          this.h.host.handleWindowFocusChanged(id)
        },
        onPosted: (message) => {
          if (message.type === WorkerInType.SurfaceFullRefresh) this.#reply(message)
        },
        onCommitDone: (commitId) => this.#reply({ type: WorkerInType.CommitDone, commitId }),
      },
    )
    this.proof = page.__stationary!
    const doc = this.h.overlay.ownerDocument
    Object.assign(doc.defaultView!, {
      document: doc,
      devicePixelRatio: 1,
      prefersReducedMotion: false,
    })
    const stage = doc.createElement('div')
    doc.body.append(stage)
    this.mainStage = stage
    this.views = new WmViews({
      engine: this.h.engine,
      clock: new ManualClock(),
      client: () => null,
      onNewTerminal: () => {},
      onToggleConsole: () => {},
      onToggleOverview: () => false,
      onLayoutApplied: () => this.h.host.handleLayoutReported(),
      onWindowHeld: (id) => this.h.host.handleWindowHeld(id),
    })
    const output = this.views.attachOutput(MAIN_OUTPUT, stage, this.#attachment.signal)
    const footer = { height: () => 0, picture: () => doc.createElement('div'), cover: () => {} }
    output.present({ ...defaultWindowParts, footer }, this.presentation.signal)
    layout(stage.children[0] as unknown as FakeElement)
  }

  attachSecondary(id = 'desktop-2') {
    const doc = new FakeDocument()
    Object.assign(doc.defaultView, {
      document: doc,
      devicePixelRatio: 1,
      prefersReducedMotion: false,
    })
    const stage = doc.createElement('div')
    doc.body.append(stage)
    this.h.engine.run([{ kind: WmCommandKind.AttachOutput, id, viewport: DEFAULT_VIEWPORT }])
    this.h.engine.frame.flush()
    const hostStage = stage as unknown as HTMLElement
    const output = this.views.attachOutput(id, hostStage, this.#secondaryAbort.signal)
    const footer = {
      height: () => 0,
      picture: () => doc.createElement('div') as unknown as HTMLElement,
      cover: () => {},
    }
    output.present({ ...defaultWindowParts, footer }, this.#secondaryAbort.signal)
    layout(stage.children[0]!)
    const dest: SurfaceDestination = {
      id,
      stage: hostStage,
      lifetime: this.#secondaryAbort.signal,
      current: () => !this.#secondaryAbort.signal.aborted && stage.isConnected,
    }
    this.secondary = dest
    return { doc, stage: hostStage, dest }
  }

  #reply(message: WorkerInMessage) {
    this.replies.push(message)
    this.onReply?.(message)
  }

  readonly hit = (mount: HTMLElement, x: number, y: number) => {
    const el = mount as unknown as FakeElement
    const start = this.h.posted.length
    el.dispatchEvent(new FakeEvent('pointerover', { clientX: x, clientY: y }))
    el.dispatchEvent(new FakeEvent('pointerleave'))
    return this.h.posted
      .slice(start)
      .flatMap((message) => (message.type === WorkerInType.PointerEnter ? [message.surfaceId] : []))
  }

  dispose() {
    this.h.dispose()
    this.#secondaryAbort.abort()
    this.#attachment.abort()
  }
}
