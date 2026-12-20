import { afterEach, describe, expect, test } from 'bun:test'
import {
  CompositorHost,
  overrideCompositorLoadersForTest,
  type CompositorHostOptions,
  type CompositorWmPort,
  type WorkerPort,
} from '../../../src/compositor/host'
import { LocalOp, type AcceptedSocket } from '../../../src/compositor/local-port'
import { createStationaryHost } from '../../../src/compositor/tree/host-crossing'
import {
  RuntimeCompositorHost,
  type RuntimeHostActivation,
} from '../../../src/compositor/tree/runtime-host'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerInMessage,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import { CompositorWorkerSession } from '../../../src/compositor/worker-session'
import type {
  DisplayHostGpuBinding,
  DisplayHostGpuClient,
  WaylandRuntimePort,
} from '../../../src/session/wayland'
import { KeyForwardResult } from '../../../src/wm'
import { FakeDocument } from '../wm/fake-dom'
import { FakeDisplay } from './fake-display'
import { commitOf, installHostGlobals, makeRegistration, makeShmCommit } from './host-harness'

const PAGE_EVENTS = [
  'pointerlockchange',
  'pointerlockerror',
  'scroll',
  'visibilitychange',
  'paste',
  'copy',
] as const

const TEST_PEER = {
  credentials: { pid: 42, uid: 1000, gid: 1000 },
  generation: 7,
  graphicsEligible: true,
} as const

function acceptedMessage(client: number): AcceptedSocket {
  return { op: LocalOp.Accepted, client, ...TEST_PEER }
}

function flushTasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function createFakeWorkerPort(posted: WorkerInMessage[]): {
  readonly port: WorkerPort
  readonly terminations: () => number
} {
  let terminated = 0
  const port: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      posted.push(message)
    },
    terminate() {
      terminated++
    },
  }
  return { port, terminations: () => terminated }
}

function createInProcessWorkerPort(posted: WorkerInMessage[]): {
  readonly port: WorkerPort
  readonly terminations: () => number
} {
  let terminated = 0
  let port: WorkerPort
  const session = new CompositorWorkerSession((message: WorkerOutMessage) => {
    port.onmessage?.({ data: message } as MessageEvent<WorkerOutMessage>)
  })
  port = {
    onmessage: null,
    onerror: null,
    postMessage(message, transfer) {
      const cloned =
        transfer && transfer.length > 0
          ? structuredClone(message, { transfer })
          : structuredClone(message)
      posted.push(cloned)
      session.handleMessage(cloned)
    },
    terminate() {
      terminated++
      session.dispose()
    },
  }
  return { port, terminations: () => terminated }
}

function createRuntimeClassWithWorker(makeWorker: () => WorkerPort) {
  let workerCreations = 0
  class TestRuntimeHost extends RuntimeCompositorHost {
    constructor(options: CompositorHostOptions, activation?: RuntimeHostActivation) {
      super(
        {
          ...options,
          createWorker: () => {
            workerCreations++
            return makeWorker()
          },
        },
        activation,
      )
    }
  }
  return {
    RuntimeCompositorHost: TestRuntimeHost as unknown as typeof RuntimeCompositorHost,
    workerCreations: () => workerCreations,
  }
}

interface LazyEnvOptions {
  readonly inputEnabled?: boolean
  readonly wm?: Partial<CompositorWmPort>
  readonly onWaylandClose?: () => Promise<void>
}

function createLazyEnv(options?: LazyEnvOptions) {
  const doc = new FakeDocument()
  const listener = new MessageChannel()
  const rects = new MessageChannel()
  const display = new FakeDisplay()
  const errors: string[] = []
  let keymapCalls = 0
  let gpuSubscriptions = 0
  let closeCalls = 0
  let gpuListener: ((client: DisplayHostGpuClient) => void) | null = null

  const wayland: WaylandRuntimePort = {
    listenerPort: listener.port1,
    readRectsPort: rects.port1,
    async createKeymap() {
      keymapCalls++
      return `keymap-${keymapCalls}`
    },
    openDisplay: async () => display,
    async close() {
      closeCalls++
      await options?.onWaylandClose?.()
    },
    onGpuClientOpen(cb) {
      gpuSubscriptions++
      gpuListener = cb
      return () => {
        gpuSubscriptions--
        if (gpuListener === cb) gpuListener = null
      }
    },
  }

  const hostOptions: CompositorHostOptions = {
    container: doc.body as unknown as HTMLElement,
    overlayRoot: doc.body as unknown as HTMLElement,
    inputEnabled: options?.inputEnabled,
    wm: {
      run() {},
      registerMount() {},
      unregisterMount() {},
      registerLayerElement() {},
      adopt: () => false,
      placeOf: () => null,
      ...options?.wm,
    },
    wayland,
    onError: (msg) => errors.push(msg),
  }

  return {
    doc,
    listener,
    rects,
    display,
    errors,
    hostOptions,
    keymapCalls: () => keymapCalls,
    gpuSubscriptions: () => gpuSubscriptions,
    closeCalls: () => closeCalls,
    emitGpuClient: (client: DisplayHostGpuClient) => gpuListener?.(client),
    domNodes: () => doc.body.children.map((node) => node.className),
    pageListeners: () =>
      Object.fromEntries(PAGE_EVENTS.map((event) => [event, doc.body.listenerCount(event)])),
    close() {
      listener.port1.close()
      listener.port2.close()
      rects.port1.close()
      rects.port2.close()
    },
  }
}

describe('CompositorHost lazy activation', () => {
  installHostGlobals()
  const restores: (() => void)[] = []

  afterEach(() => {
    while (restores.length > 0) restores.pop()!()
  })

  test('stays idle with zero worker, DOM nodes, page listeners, or keymap IPC before first client', async () => {
    const env = createLazyEnv()
    let runtimeLoads = 0
    let stationaryLoads = 0
    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: async () => {
          runtimeLoads++
          return { RuntimeCompositorHost }
        },
        loadStationary: async () => {
          stationaryLoads++
          return { createStationaryHost }
        },
      }),
    )

    const host = new CompositorHost(env.hostOptions)
    try {
      expect(runtimeLoads).toBe(0)
      expect(stationaryLoads).toBe(0)
      expect(env.keymapCalls()).toBe(0)
      expect(env.domNodes()).toEqual([])
      expect(env.pageListeners()).toEqual(Object.fromEntries(PAGE_EVENTS.map((e) => [e, 0])))
      expect(env.gpuSubscriptions()).toBe(1)

      expect(host.surfaceCount).toBe(0)
      expect(host.gpuBindingCount).toBe(0)
      expect(host.popupCount).toBe(0)
      expect(host.imeActive).toBe(false)
      expect(host.focusedWindowId).toBeNull()
      expect(host.focusedConnectionGen).toBeNull()
      expect(host.hasPendingClipboardExport).toBe(false)
      expect(host.acceptsInput(null)).toBe(false)
      expect(host.ownsImeField('wl-1', null)).toBe(false)
      expect(host.getAppliedCursor(1)).toBeUndefined()
      expect(host.awaitsTextField('wl-1')).toBe(false)
      expect(host.handleWindowCloseRequested('wl-1')).toBe(false)
      expect(host.handleKeyDown({} as KeyboardEvent)).toBe(KeyForwardResult.Ignored)
      expect(host.handleKeyUp({} as KeyboardEvent)).toBe(false)
      expect(await host.moveWindowToDocument('wl-1', env.doc as unknown as Document)).toBe(false)
      expect(await host.readActiveSelectionText()).toEqual({
        ok: false,
        error: 'No active Wayland client selection',
      })
      expect(await host.exportSelectionToHostClipboard()).toEqual({
        ok: false,
        error: 'No active Wayland client selection',
      })
      expect(await host.confirmPendingClipboardExport()).toEqual({
        ok: false,
        error: 'No pending clipboard export',
      })

      host.setInputEnabled(false)
      expect(await host.readActiveSelectionText()).toEqual({
        ok: false,
        error: 'Compositor input disabled',
      })
      expect(runtimeLoads).toBe(0)
    } finally {
      host.dispose()
      env.close()
    }
  })

  test('buffers Accepted sockets during dynamic import and transfers ports without losing or reordering messages', async () => {
    const env = createLazyEnv()
    const posted: WorkerInMessage[] = []
    const worker = createInProcessWorkerPort(posted)
    const runtimeMod = createRuntimeClassWithWorker(() => worker.port)
    const gate = Promise.withResolvers<{
      readonly RuntimeCompositorHost: typeof RuntimeCompositorHost
    }>()
    let runtimeLoads = 0
    let stationaryLoads = 0

    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: () => {
          runtimeLoads++
          return gate.promise
        },
        loadStationary: async () => {
          stationaryLoads++
          return { createStationaryHost }
        },
      }),
    )

    const receivedClients: number[] = []
    env.listener.port2.onmessage = (
      event: MessageEvent<{ readonly op?: string; readonly client?: number }>,
    ) => {
      if (event.data?.op === LocalOp.Receive && typeof event.data.client === 'number') {
        receivedClients.push(event.data.client)
      }
    }
    env.listener.port2.start()

    const host = new CompositorHost(env.hostOptions)
    try {
      // Three clients connect while the dynamic import is still pending.
      env.listener.port2.postMessage(acceptedMessage(101))
      env.listener.port2.postMessage(acceptedMessage(102))
      env.listener.port2.postMessage(acceptedMessage(103))
      await flushTasks()

      expect(runtimeLoads).toBe(1)
      expect(stationaryLoads).toBe(0)
      expect(runtimeMod.workerCreations()).toBe(0)
      expect(env.keymapCalls()).toBe(0)
      expect(env.domNodes()).toEqual([])

      // Queue a fourth client right as the import resolves so it travels inside the transferred port.
      env.listener.port2.postMessage(acceptedMessage(104))
      gate.resolve({ RuntimeCompositorHost: runtimeMod.RuntimeCompositorHost })
      await flushTasks()

      expect(runtimeMod.workerCreations()).toBe(1)
      expect(env.keymapCalls()).toBe(1)
      expect(env.domNodes()).toEqual(['wos-ime-input', 'wos-popup-layer'])
      expect(env.gpuSubscriptions()).toBe(1)

      const init = posted.find((m) => m.type === WorkerInType.Init)
      expect(init).toBeDefined()
      expect(init?.type === WorkerInType.Init ? init.accepted?.map((s) => s.client) : []).toEqual([
        101, 102, 103,
      ])

      // A fifth client connects after the port has been transferred to the worker via structuredClone.
      env.listener.port2.postMessage(acceptedMessage(105))
      await flushTasks()

      expect(receivedClients).toEqual([101, 102, 103, 104, 105])
      expect(stationaryLoads).toBe(0)

      host.dispose()
      host.dispose()
      expect(worker.terminations()).toBe(1)
      expect(env.domNodes()).toEqual([])
      expect(env.gpuSubscriptions()).toBe(0)
      expect(env.pageListeners()).toEqual(Object.fromEntries(PAGE_EVENTS.map((e) => [e, 0])))
    } finally {
      host.dispose()
      env.close()
    }
  })

  test('dispose() before first client detaches listeners and prevents late activation', async () => {
    const env = createLazyEnv()
    let runtimeLoads = 0
    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: async () => {
          runtimeLoads++
          return { RuntimeCompositorHost }
        },
      }),
    )

    const host = new CompositorHost(env.hostOptions)
    try {
      expect(env.gpuSubscriptions()).toBe(1)
      host.dispose()
      host.dispose()
      expect(env.gpuSubscriptions()).toBe(0)
      expect(env.hostOptions.wayland.listenerPort.onmessage).toBeNull()

      env.listener.port2.postMessage(acceptedMessage(201))
      await flushTasks()

      expect(runtimeLoads).toBe(0)
      expect(env.keymapCalls()).toBe(0)
      expect(env.domNodes()).toEqual([])
      expect(env.errors).toEqual([])
    } finally {
      host.dispose()
      env.close()
    }
  })

  test('dispose() mid-import leaves zero leaks whether the pending import resolves or rejects', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const env = createLazyEnv()
      const posted: WorkerInMessage[] = []
      const worker = createFakeWorkerPort(posted)
      const runtimeMod = createRuntimeClassWithWorker(() => worker.port)
      const gate = Promise.withResolvers<{
        readonly RuntimeCompositorHost: typeof RuntimeCompositorHost
      }>()

      const restore = overrideCompositorLoadersForTest({ loadRuntime: () => gate.promise })
      const host = new CompositorHost(env.hostOptions)
      try {
        env.listener.port2.postMessage(acceptedMessage(301))
        await flushTasks()
        expect(env.gpuSubscriptions()).toBe(1)

        host.dispose()
        expect(env.gpuSubscriptions()).toBe(0)
        expect(env.hostOptions.wayland.listenerPort.onmessage).toBeNull()

        if (outcome === 'resolve') {
          gate.resolve({ RuntimeCompositorHost: runtimeMod.RuntimeCompositorHost })
        } else {
          gate.reject(new Error('Chunk fetch aborted'))
        }
        await flushTasks()

        expect(runtimeMod.workerCreations()).toBe(0)
        expect(posted).toEqual([])
        expect(env.keymapCalls()).toBe(0)
        expect(env.domNodes()).toEqual([])
        expect(env.errors).toEqual([])
      } finally {
        host.dispose()
        restore()
        env.close()
      }
    }
  })

  test('failed first import closes the Wayland listener so waiting clients disconnect and later connects fail', async () => {
    const waitingClients = new Set<number>()
    const disconnectedClients: number[] = []
    let listenerOpen = true

    const connectClient = (clientId: number, port: MessagePort): boolean => {
      if (!listenerOpen) return false
      waitingClients.add(clientId)
      port.postMessage(acceptedMessage(clientId))
      return true
    }

    const firstEnv = createLazyEnv({
      onWaylandClose: async () => {
        listenerOpen = false
        for (const id of waitingClients) disconnectedClients.push(id)
        waitingClients.clear()
        throw new Error('Close error should not surface unhandled')
      },
    })
    const posted: WorkerInMessage[] = []
    const worker = createFakeWorkerPort(posted)
    const runtimeMod = createRuntimeClassWithWorker(() => worker.port)
    let attempts = 0

    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: async () => {
          attempts++
          if (attempts === 1) throw new Error('Network chunk failure')
          return { RuntimeCompositorHost: runtimeMod.RuntimeCompositorHost }
        },
      }),
    )

    const firstHost = new CompositorHost(firstEnv.hostOptions)
    try {
      expect(connectClient(401, firstEnv.listener.port2)).toBe(true)
      await flushTasks()

      expect(attempts).toBe(1)
      expect(firstEnv.closeCalls()).toBe(1)
      expect(disconnectedClients).toEqual([401])
      expect(connectClient(402, firstEnv.listener.port2)).toBe(false)
      expect(firstEnv.errors).toEqual(['Network chunk failure'])
      expect(firstEnv.gpuSubscriptions()).toBe(0)
      expect(firstEnv.domNodes()).toEqual([])
      expect(runtimeMod.workerCreations()).toBe(0)
    } finally {
      firstHost.dispose()
      firstEnv.close()
    }

    const secondEnv = createLazyEnv()
    const secondHost = new CompositorHost(secondEnv.hostOptions)
    try {
      secondEnv.listener.port2.postMessage(acceptedMessage(403))
      await flushTasks()

      expect(attempts).toBe(2)
      expect(secondEnv.errors).toEqual([])
      expect(runtimeMod.workerCreations()).toBe(1)
      expect(secondEnv.domNodes()).toEqual(['wos-ime-input', 'wos-popup-layer'])
    } finally {
      secondHost.dispose()
      secondEnv.close()
    }
  })

  test('re-entrant dispose() during cold activation tears down the newly constructed runtime without leaks', async () => {
    const posted: WorkerInMessage[] = []
    const worker = createFakeWorkerPort(posted)
    const runtimeMod = createRuntimeClassWithWorker(() => worker.port)
    let host: CompositorHost | null = null
    let observeCalls = 0

    const env = createLazyEnv({
      wm: {
        observeDesktops() {
          observeCalls++
          host?.dispose()
        },
      },
    })
    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: async () => ({ RuntimeCompositorHost: runtimeMod.RuntimeCompositorHost }),
      }),
    )

    host = new CompositorHost(env.hostOptions)
    try {
      env.listener.port2.postMessage(acceptedMessage(450))
      await flushTasks()

      expect(observeCalls).toBe(1)
      expect(runtimeMod.workerCreations()).toBe(1)
      expect(worker.terminations()).toBe(1)
      expect(posted.at(-1)).toEqual({ type: WorkerInType.Dispose })
      expect(env.gpuSubscriptions()).toBe(0)
      expect(env.domNodes()).toEqual([])
      expect(env.pageListeners()).toEqual(Object.fromEntries(PAGE_EVENTS.map((e) => [e, 0])))
      expect(env.errors).toEqual([])

      // A follow-up dispose() remains an idempotent no-op.
      host.dispose()
      expect(worker.terminations()).toBe(1)
    } finally {
      host.dispose()
      env.close()
    }
  })

  function setupFakeWorkerHost(options?: LazyEnvOptions) {
    const posted: WorkerInMessage[] = []
    const worker = createFakeWorkerPort(posted)
    const runtimeMod = createRuntimeClassWithWorker(() => worker.port)
    const env = createLazyEnv(options)
    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: async () => ({ RuntimeCompositorHost: runtimeMod.RuntimeCompositorHost }),
      }),
    )
    return { posted, worker, runtimeMod, env }
  }

  test('throwing from wm.observeDesktops during activation rolls back all resources and closes Wayland', async () => {
    const { worker, runtimeMod, env } = setupFakeWorkerHost({
      wm: {
        observeDesktops() {
          throw new Error('Desktop observer failed')
        },
      },
    })

    const host = new CompositorHost(env.hostOptions)
    try {
      env.listener.port2.postMessage(acceptedMessage(460))
      await flushTasks()

      expect(runtimeMod.workerCreations()).toBe(1)
      expect(worker.terminations()).toBe(1)
      expect(env.closeCalls()).toBe(1)
      expect(env.gpuSubscriptions()).toBe(0)
      expect(env.domNodes()).toEqual([])
      expect(env.pageListeners()).toEqual(Object.fromEntries(PAGE_EVENTS.map((e) => [e, 0])))
      expect(env.errors).toEqual(['Desktop observer failed'])
    } finally {
      host.dispose()
      env.close()
    }
  })

  test('pre-ready worker error disposes the runtime, closes Wayland, removes DOM nodes, and reports once', async () => {
    const { worker, runtimeMod, env } = setupFakeWorkerHost({
      onWaylandClose: async () => {
        throw new Error('Close rejection must stay handled')
      },
    })

    const host = new CompositorHost(env.hostOptions)
    try {
      env.listener.port2.postMessage(acceptedMessage(470))
      await flushTasks()

      expect(runtimeMod.workerCreations()).toBe(1)
      expect(env.domNodes()).toEqual(['wos-ime-input', 'wos-popup-layer'])
      expect(env.gpuSubscriptions()).toBe(1)

      let prevented = false
      const startupError = worker.port.onerror
      expect(startupError).toBeDefined()
      startupError?.({
        message: 'Failed to load worker script',
        preventDefault() {
          prevented = true
        },
      } as unknown as ErrorEvent)
      // Repeating the same handler must be a no-op once teardown ran.
      startupError?.({ message: 'Duplicate error' } as unknown as ErrorEvent)
      await flushTasks()

      expect(prevented).toBe(true)
      expect(worker.terminations()).toBe(1)
      expect(env.closeCalls()).toBe(1)
      expect(env.domNodes()).toEqual([])
      expect(env.gpuSubscriptions()).toBe(0)
      expect(env.pageListeners()).toEqual(Object.fromEntries(PAGE_EVENTS.map((e) => [e, 0])))
      expect(env.errors).toEqual(['Failed to load worker script'])

      host.dispose()
      expect(worker.terminations()).toBe(1)
    } finally {
      host.dispose()
      env.close()
    }
  })

  test('post-ready worker error reports via onError without disposing the compositor or closing Wayland', async () => {
    const { worker, env } = setupFakeWorkerHost()

    const host = new CompositorHost(env.hostOptions)
    try {
      env.listener.port2.postMessage(acceptedMessage(471))
      await flushTasks()

      worker.port.onmessage?.({
        data: { type: WorkerOutType.Ready },
      } as MessageEvent<WorkerOutMessage>)
      worker.port.onerror?.({ message: 'Transient worker runtime error' } as ErrorEvent)
      await flushTasks()

      expect(env.errors).toEqual(['Transient worker runtime error'])
      expect(worker.terminations()).toBe(0)
      expect(env.closeCalls()).toBe(0)
      expect(env.domNodes()).toEqual(['wos-ime-input', 'wos-popup-layer'])
      expect(env.gpuSubscriptions()).toBe(1)
    } finally {
      host.dispose()
      env.close()
    }
  })

  test('retireDocument before activation does not strongly retain closed documents', async () => {
    const env = createLazyEnv()
    const host = new CompositorHost(env.hostOptions)
    try {
      const refs: WeakRef<FakeDocument>[] = []
      const createAndRetire = () => {
        for (let i = 0; i < 4; i++) {
          const closedDoc = new FakeDocument()
          refs.push(new WeakRef(closedDoc))
          host.retireDocument(closedDoc as unknown as Document, true)
          host.retireDocument(closedDoc as unknown as Document, false)
        }
      }
      createAndRetire()

      let surviving = refs.length
      for (let attempt = 0; attempt < 10 && surviving > 0; attempt++) {
        Bun.gc(true)
        await flushTasks()
        surviving = refs.filter((ref) => ref.deref() !== undefined).length
      }
      expect(surviving).toBe(0)
    } finally {
      host.dispose()
      env.close()
    }
  })

  test('onGpuClientOpen triggers lazy activation and forwards queued output, clipboard, and hiding document state', async () => {
    const env = createLazyEnv()
    const posted: WorkerInMessage[] = []
    const worker = createFakeWorkerPort(posted)
    const runtimeMod = createRuntimeClassWithWorker(() => worker.port)
    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: async () => ({ RuntimeCompositorHost: runtimeMod.RuntimeCompositorHost }),
      }),
    )

    const host = new CompositorHost(env.hostOptions)
    const gpuAbort = new AbortController()
    let bindCalls = 0
    const gpuClient: DisplayHostGpuClient = {
      signal: gpuAbort.signal,
      pid: TEST_PEER.credentials.pid,
      generation: TEST_PEER.generation,
      async bind(_surface, resizeGeneration): Promise<DisplayHostGpuBinding> {
        bindCalls++
        return {
          id: 9,
          resizeGeneration,
          async commit() {},
          async abandon() {},
          async dispose() {},
        }
      },
    }

    const retiredDoc = new FakeDocument() as unknown as Document
    const liveDoc = new FakeDocument() as unknown as Document
    try {
      host.updateOutput({ width: 1920, height: 1080, scale: 2 })
      host.importHostClipboardText('pre-activation-text')
      host.handleWindowHeld('wl-1')
      host.retireDocument(retiredDoc, true)

      env.emitGpuClient(gpuClient)
      await flushTasks()

      expect(runtimeMod.workerCreations()).toBe(1)
      const init = posted.find((m) => m.type === WorkerInType.Init)
      expect(init?.type === WorkerInType.Init ? init.output : null).toMatchObject({
        width: 1920,
        height: 1080,
        scale: 2,
      })
      expect(posted).toContainEqual({
        type: WorkerInType.SetHostSelection,
        text: 'pre-activation-text',
      })

      // Verify the buffered GPU client was forwarded to GpuHost and binds cleanly.
      worker.port.onmessage?.({
        data: {
          type: WorkerOutType.GpuBind,
          connectionGen: 1,
          surfaceId: 10,
          surfaceIncarnation: 1,
          bindingKey: 1,
          resizeGeneration: 1,
          peer: { pid: TEST_PEER.credentials.pid, generation: TEST_PEER.generation },
        },
      } as MessageEvent<WorkerOutMessage>)
      await flushTasks()

      expect(bindCalls).toBe(1)
      expect(posted).toContainEqual(
        expect.objectContaining({ type: WorkerInType.GpuBound, bindingId: 9 }),
      )

      // Map a real Wayland window so moveWindowToDocument exercises document liveness directly.
      worker.port.onmessage?.({
        data: { type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() },
      } as MessageEvent<WorkerOutMessage>)
      worker.port.onmessage?.({
        data: commitOf(makeShmCommit(200, 150)),
      } as MessageEvent<WorkerOutMessage>)
      await flushTasks()

      expect(await host.moveWindowToDocument('wl-1', retiredDoc)).toBe(false)
      expect(await host.moveWindowToDocument('wl-1', liveDoc)).toBe(true)
    } finally {
      gpuAbort.abort()
      host.dispose()
      env.close()
    }
  })

  test('loads stationary module dynamically only when stationarySession() is enabled', async () => {
    const scope = globalThis as typeof globalThis & {
      __stationaryEnabled?: boolean
      __stationary?: unknown
    }
    const prevEnabled = scope.__stationaryEnabled
    const prevProof = scope.__stationary
    const env = createLazyEnv()
    const posted: WorkerInMessage[] = []
    const worker = createFakeWorkerPort(posted)
    const runtimeMod = createRuntimeClassWithWorker(() => worker.port)
    let stationaryLoads = 0

    restores.push(
      overrideCompositorLoadersForTest({
        loadRuntime: async () => ({ RuntimeCompositorHost: runtimeMod.RuntimeCompositorHost }),
        loadStationary: async () => {
          stationaryLoads++
          return { createStationaryHost }
        },
      }),
    )

    scope.__stationaryEnabled = true
    const host = new CompositorHost(env.hostOptions)
    try {
      expect(stationaryLoads).toBe(0)
      env.listener.port2.postMessage(acceptedMessage(501))
      await flushTasks()

      expect(stationaryLoads).toBe(1)
      const init = posted.find((m) => m.type === WorkerInType.Init)
      expect(init?.type === WorkerInType.Init ? init.stationary : undefined).toBe(true)
      expect(scope.__stationary).toBeDefined()
    } finally {
      host.dispose()
      env.close()
      if (prevEnabled === undefined) delete scope.__stationaryEnabled
      else scope.__stationaryEnabled = prevEnabled
      if (prevProof === undefined) delete scope.__stationary
      else scope.__stationary = prevProof
    }
  })
})
