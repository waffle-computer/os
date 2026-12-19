import { describe, expect, test } from 'bun:test'
import {
  CompositorHost,
  type CompositorHostOptions,
  type WorkerPort,
} from '../../../src/compositor/host'
import { WorkerInType, type WorkerInMessage } from '../../../src/compositor/worker-protocol'
import { FakeDocument } from '../wm/fake-dom'
import { FakeDisplay } from './fake-display'
import { installHostGlobals } from './host-harness'

const Failure = { Create: 'worker creation', Init: 'the first Init post' } as const
const PAGE_EVENTS = [
  'pointerlockchange',
  'pointerlockerror',
  'scroll',
  'visibilitychange',
  'paste',
  'copy',
]

function worker(failure?: Error) {
  const posts: WorkerInMessage['type'][] = []
  let terminations = 0
  const port: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage(message, transfer) {
      posts.push(message.type)
      if (message.type !== WorkerInType.Init) return
      expect(transfer).toHaveLength(2)
      expect(transfer?.[0]).toBe(message.listenerPort)
      expect(transfer?.[1]).toBe(message.readRectsPort)
      if (failure) throw failure
    },
    terminate() {
      terminations++
      if (failure) throw new Error('worker already stopped')
    },
  }
  return { port, posts, terminations: () => terminations }
}

function page() {
  const { body } = new FakeDocument()
  const listener = new MessageChannel()
  const rects = new MessageChannel()
  let subscriptions = 0
  const options: CompositorHostOptions = {
    container: body as unknown as HTMLElement,
    wm: {
      run() {},
      registerMount() {},
      unregisterMount() {},
      registerLayerElement() {},
      adopt: () => false,
      placeOf: () => null,
    },
    wayland: {
      listenerPort: listener.port1,
      readRectsPort: rects.port1,
      createKeymap: async () => 'keymap',
      openDisplay: async () => new FakeDisplay(),
      async close() {},
      onGpuClientOpen() {
        subscriptions++
        return () => {
          subscriptions--
        }
      },
    },
  }
  return {
    start: (createWorker: () => WorkerPort) => new CompositorHost({ ...options, createWorker }),
    resources: () => ({
      nodes: body.children.map((node) => node.className),
      listeners: Object.fromEntries(PAGE_EVENTS.map((event) => [event, body.listenerCount(event)])),
      subscriptions,
    }),
    close() {
      listener.port1.close()
      listener.port2.close()
      rects.port1.close()
      rects.port2.close()
    },
  }
}

function checkSetup(failure: (typeof Failure)[keyof typeof Failure]) {
  const { start, resources, close } = page()
  const empty = resources()
  const error = new Error(failure)
  const failed = worker(error)
  const init = failure === Failure.Init
  const createWorker = () => {
    if (!init) throw error
    return failed.port
  }
  let host: CompositorHost | undefined
  let caught: unknown
  try {
    host = start(createWorker)
  } catch (cause) {
    caught = cause
  }
  try {
    expect(caught).toBe(error)
    expect(failed.posts).toEqual(init ? [WorkerInType.Init] : [])
    expect({ ...resources(), terminations: failed.terminations() }).toEqual({
      ...empty,
      terminations: init ? 1 : 0,
    })
    expect(failed.port.onmessage).toBeNull()
    expect(failed.port.onerror).toBeNull()

    const retry = worker()
    host = start(() => retry.port)
    expect(resources()).toEqual({
      nodes: ['wos-ime-input', 'wos-popup-layer'],
      listeners: Object.fromEntries(PAGE_EVENTS.map((event) => [event, 1])),
      subscriptions: 1,
    })
    expect(retry.posts[0]).toBe(WorkerInType.Init)
    host.dispose()
    host.dispose()
    expect(retry.posts.at(-1)).toBe(WorkerInType.Dispose)
    expect(retry.terminations()).toBe(1)
    expect(resources()).toEqual(empty)
  } finally {
    host?.dispose()
    close()
  }
}

describe('CompositorHost setup', () => {
  installHostGlobals()
  test.each(Object.values(Failure))('releases the page and allows retry after %s fails', checkSetup)
})
