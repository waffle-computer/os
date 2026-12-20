import { expect, test } from 'bun:test'
import { WaffleWebgpuSurfaceV1RevokeReason } from '../../../src/compositor/protocol/enums'
import { GpuHost } from '../../../src/compositor/gpu-host'
import { WorkerInType, type WorkerInMessage } from '../../../src/compositor/worker-protocol'
import type { GpuTarget } from '../../../src/compositor/ports'
import type { DisplayHostGpuBinding, DisplayHostSurface } from '../../../src/session/wayland'

const peer = { pid: 23, generation: 7 }
const target = {
  peer,
  connectionGen: 3,
  bindingKey: 1,
  resizeGeneration: 2,
  surfaceId: 10,
  surfaceIncarnation: 14,
}
const sibling = { ...target, bindingKey: 2, surfaceId: 11, surfaceIncarnation: 15 }

function frame(window: GpuTarget, ticket: number) {
  const { bindingKey, resizeGeneration } = window
  return {
    ...window,
    gpu: { bindingKey, resizeGeneration, ticket, width: 64, height: 64, bufferId: 21 },
  }
}

function fixture() {
  const messages: WorkerInMessage[] = []
  const disposed: number[] = []
  const abandoned: number[] = []
  const submitted: number[] = []
  const hidden = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const revoked = Promise.withResolvers<void>()
  const bound = Promise.withResolvers<void>()
  const both = Promise.withResolvers<void>()
  const reconnected = Promise.withResolvers<void>()
  const surface = (id: number): DisplayHostSurface => ({
    id,
    async presentShm() {},
    async rebindSink() {
      return { republished: false, retainedLost: false }
    },
    unmap() {},
    dispose() {},
  })
  const host = new GpuHost(
    (message) => {
      messages.push(message)
      if (message.type === WorkerInType.GpuRevoked) revoked.resolve()
      if (message.type !== WorkerInType.GpuBound) return
      if (message.connectionGen !== target.connectionGen) reconnected.resolve()
      if (message.bindingKey === target.bindingKey) bound.resolve()
      if (message.bindingKey === sibling.bindingKey) both.resolve()
    },
    async (key) =>
      key.surfaceIncarnation === 14 || key.surfaceIncarnation === 15
        ? surface(key.surfaceId)
        : undefined,
  )
  function binding(id: number): DisplayHostGpuBinding {
    return {
      id: 100 + id,
      resizeGeneration: target.resizeGeneration,
      async commit(ticket) {
        submitted.push(ticket)
        if (id === target.surfaceId) return hidden.promise
      },
      async abandon(ticket) {
        abandoned.push(ticket)
      },
      async dispose() {
        disposed.push(id)
        waiting.resolve()
      },
    }
  }
  const lifetime = new AbortController()
  const client = {
    signal: lifetime.signal,
    ...peer,
    async bind(s: DisplayHostSurface) {
      return binding(s.id)
    },
  }
  return {
    lifetime,
    host,
    messages,
    disposed,
    revoked,
    abandoned,
    submitted,
    hidden,
    waiting,
    bound,
    both,
    reconnected,
    binding,
    client,
  }
}

async function openWindows() {
  const h = fixture()
  h.host.opened(h.client)
  h.host.bind(target)
  h.host.bind(sibling)
  await Promise.all([h.bound.promise, h.both.promise])
  return h
}

test('a hidden window waiting for publication cannot block its sibling', async () => {
  const h = await openWindows()
  expect(h.messages[0]).toMatchObject({ type: WorkerInType.GpuBound, bindingId: 110 })
  const pending = h.host.commit(frame(target, 4))
  expect(await h.host.commit(frame(sibling, 5))).toBe(true)
  expect(h.messages.at(-1)).toMatchObject({ type: WorkerInType.GpuPublished, ticket: 5 })
  expect(await h.host.commit(frame({ ...sibling, surfaceIncarnation: 99 }, 6))).toBe(false)
  expect(await h.host.commit(frame({ ...sibling, resizeGeneration: 1 }, 7))).toBe(false)
  expect(h.submitted).toEqual([4, 5])
  h.host.unbind(target)
  await h.waiting.promise
  expect(h.disposed).toEqual([10])
  h.hidden.resolve()
  expect(await pending).toBe(true)
  expect(h.messages.at(-1)).toMatchObject({ ticket: 5 })
  await h.host.abandon(sibling, 8)
  expect(h.abandoned).toEqual([8])
  expect(await h.host.commit(frame(sibling, 9))).toBe(true)
  h.host.disconnect(target.connectionGen)
  await Promise.resolve()
  expect(h.disposed).toEqual([10, 11])
  h.host.dispose()
})

test('a replacement image revokes both windows and cannot take over an inherited socket', async () => {
  const h = await openWindows()
  h.host.opened({ ...h.client, generation: 8, signal: new AbortController().signal })
  h.host.bind(target)
  expect(h.messages.slice(2).map((m) => m.type)).toEqual(Array(3).fill(WorkerInType.GpuRevoked))
  await h.waiting.promise
  expect(h.disposed).toEqual([10, 11])
  h.lifetime.abort()
  h.host.bind({ ...target, connectionGen: 4, peer: { ...peer, generation: 8 } })
  await h.reconnected.promise
  expect(h.messages.at(-1)).toMatchObject({ type: WorkerInType.GpuBound, connectionGen: 4 })
  h.host.dispose()
})

test('missing and foreign GPU clients cannot bind', () => {
  const h = fixture()
  h.host.bind(target)
  h.host.opened({ ...h.client, pid: 99 })
  h.host.bind(target)
  expect(h.messages.map((m) => m.type)).toEqual([WorkerInType.GpuRevoked, WorkerInType.GpuRevoked])
  h.host.dispose()
})

test('disconnect during bind disposes a late acknowledgement without publishing it', async () => {
  const h = fixture()
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<DisplayHostGpuBinding>()
  h.host.opened({
    ...h.client,
    bind() {
      started.resolve()
      return late.promise
    },
  })
  h.host.bind(target)
  await started.promise
  expect(h.messages).toEqual([])
  h.host.disconnect(target.connectionGen)
  late.resolve(h.binding(10))
  await h.waiting.promise
  expect(h.messages).toEqual([])
  expect(h.disposed).toEqual([10])
  h.host.dispose()
})

test('a missing incarnation or rejected display bind sends revoked without a binding ID', async () => {
  for (const surfaceIncarnation of [99, 14]) {
    const h = fixture()
    h.host.opened({
      ...h.client,
      async bind() {
        throw new Error('revoked')
      },
    })
    h.host.bind({ ...target, surfaceIncarnation })
    await h.revoked.promise
    expect(h.messages.map((message) => message.type)).toEqual([WorkerInType.GpuRevoked])
    h.host.dispose()
  }
})

test('a failed publication retires that window without releasing a sibling', async () => {
  const h = await openWindows()
  const publication = h.host.commit(frame(target, 5))
  h.hidden.reject(new Error('unmapped'))
  expect(await publication).toBe(false)
  expect(h.messages.at(-1)).toMatchObject({ type: WorkerInType.GpuRevoked, bindingKey: 1 })
  expect(await h.host.commit(frame(sibling, 5))).toBe(true)
  expect(h.disposed).toEqual([10])
  h.host.dispose()
})

test('client abort immediately revokes every binding, and the worker hears of no late frame', async () => {
  const h = await openWindows()
  const pending = h.host.commit(frame(target, 5))
  h.lifetime.abort()
  const expected = {
    type: WorkerInType.GpuRevoked,
    reason: WaffleWebgpuSurfaceV1RevokeReason.GrantRevoked,
  }
  expect(h.messages.slice(2)).toEqual([
    { ...target, ...expected },
    { ...sibling, ...expected },
  ])
  h.hidden.resolve()
  expect(await pending).toBe(true)
  expect(h.messages).toHaveLength(4)
  await h.waiting.promise
  expect(h.disposed).toEqual([10, 11])
  h.host.opened(h.client)
  h.host.bind(target)
  expect(h.messages.at(-1)).toEqual({ ...target, ...expected })
  h.host.dispose()
})

test('disposing the host unsubscribes from grant loss', async () => {
  const h = await openWindows()
  h.host.dispose()
  h.lifetime.abort()
  await h.waiting.promise
  expect(h.disposed).toEqual([10, 11])
  expect(h.messages).toHaveLength(2)
})
