import { afterEach, expect, test } from 'bun:test'
import { Stationary } from '../../../src/compositor/tree/stationary'
import { SurfaceTrees } from '../../../src/compositor/tree/surface-tree'
import { surfaceKey } from '../../../src/compositor/surface-turns'
import type { SoftwareOutput } from '../../../src/session/wayland'
import { FakeDocument } from '../wm/fake-dom'
import { FakeDisplay } from './fake-display'
import { makeShmCommit } from './host-harness'

const ROOT = surfaceKey(1, 10, 1)
const CHILD = surfaceKey(1, 13, 1)
const LINK = { surfaceId: 13, incarnation: 1, link: 1, x: 1, y: 2 }
const root = (commitSeq: number, x = 1) =>
  makeShmCommit(8, 8, { commitSeq, subsurfacesAbove: [{ ...LINK, x }] })
const child = (commitSeq: number) => makeShmCommit(2, 2, { commitSeq, surfaceId: 13 })
const scope = globalThis as typeof globalThis & {
  __stationary?: { read(): { events: unknown[] } }
  __stationaryEnabled?: boolean
}
const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  delete scope.__stationary
  delete scope.__stationaryEnabled
})

function harness() {
  const doc = new FakeDocument()
  const host = doc.createElement('div') as unknown as HTMLElement
  const canvas = doc.createElement('canvas') as unknown as HTMLCanvasElement
  const trees = new SurfaceTrees<HTMLElement>(() => {})
  trees.openRoot(ROOT, host)
  const calls: string[] = []
  const control = { eligible: true, refuse: false }
  const output: SoftwareOutput = {
    root: { id: 1 },
    async attach() {
      throw Error('No export expected')
    },
    retired: new AbortController().signal,
    async createImage() {
      return { id: 2 }
    },
    async retire() {
      throw Error('unexpected retire')
    },
    async stage() {
      calls.push('stage')
      return { async discard() {} }
    },
    async retain() {
      throw Error('unexpected retain')
    },
    async present(target) {
      if (!target.current()) throw Error('not current')
      if (control.refuse) throw Error('refused before consumption')
      if (!canvas.isConnected) host.append(canvas)
      target.installed(canvas)
    },
    async dispose() {
      calls.push('dispose')
      canvas.remove()
    },
  }
  const display = Object.assign(new FakeDisplay(), { createSoftwareOutput: async () => output })
  const owner = new Stationary({
    trees,
    presentation: () => new AbortController().signal,
    stop: () => calls.push('stop'),
    display: async () => display,
    frame: (p) =>
      p.pixels
        ? { width: p.bufferWidth, height: p.bufferHeight, pixels: p.pixels, format: p.format }
        : null,
    mount: () => host,
    register: () => ({
      current: () => control.eligible,
      commit: () => {
        calls.push('show')
        return true
      },
      discard: () => calls.push('discard'),
    }),
    applied: () => calls.push('applied'),
    failed: () => calls.push('failed'),
  })
  cleanups.push(() => owner.dispose())
  return { trees, control, owner, calls, host }
}

test('a refused cold installation exposes no geometry or seat and the next valid frame maps once', async () => {
  const { trees, control, owner, calls, host } = harness()
  control.refuse = true
  await owner.commit(1, [root(1), child(1)])
  expect(calls).toEqual(['stage', 'discard', 'failed'])
  expect(host.isConnected).toBe(false)
  expect(trees.hitTest(ROOT, 1, 2)).toBeNull()
  control.refuse = false
  await owner.commit(2, [root(2), child(2)])
  expect(calls.slice(3)).toEqual(['stage', 'show', 'applied'])
  expect(host.hidden).toBe(false)
  expect(trees.hitTest(ROOT, 1, 2)?.key).toBe(CHILD)
})

test('a refused replacement or stale registration keeps the last accepted hit transform', async () => {
  const { trees, control, owner, calls, host } = harness()
  await owner.commit(1, [root(1), child(1)])
  const original = host.children[0]
  expect(original?.isConnected).toBe(true)
  control.refuse = true
  await owner.commit(2, [root(2, 5), child(2)])
  expect(trees.hitTest(ROOT, 1, 2)?.key).toBe(CHILD)
  expect(trees.hitTest(ROOT, 5, 2)?.key).toBe(ROOT)
  control.refuse = false
  control.eligible = false
  await owner.commit(3, [root(3, 5), child(3)])
  expect(trees.hitTest(ROOT, 1, 2)?.key).toBe(CHILD)
  expect(host.children[0]).toBe(original)
  expect(calls.slice(3)).toEqual(['stage', 'failed', 'stage', 'failed'])
  control.eligible = true
  await owner.commit(4, [root(4, 5), child(4)])
  expect(trees.hitTest(ROOT, 5, 2)?.key).toBe(CHILD)
  expect(trees.hitTest(ROOT, 1, 2)?.key).toBe(ROOT)
  expect(calls.slice(7)).toEqual(['stage', 'applied'])
})

test('proof global is absent by default, bounded when enabled, and cleaned up without clobbering a newer instance', async () => {
  const defaultRun = harness()
  await defaultRun.owner.commit(1, [root(1), child(1)])
  expect('__stationary' in scope).toBe(false)
  defaultRun.owner.dispose()

  scope.__stationaryEnabled = true
  const first = harness()
  const firstProof = scope.__stationary
  expect(firstProof).toBeDefined()
  for (let seq = 1; seq <= 200; seq++) {
    await first.owner.commit(seq, [root(seq), child(seq)])
  }
  const bounded = firstProof!.read().events
  expect(bounded.length).toBeLessThanOrEqual(512)
  expect(bounded.length).toBe(512)

  const second = harness()
  const secondProof = scope.__stationary
  expect(secondProof).toBeDefined()
  expect(secondProof).not.toBe(firstProof)

  first.owner.dispose()
  expect(scope.__stationary).toBe(secondProof)

  second.owner.dispose()
  expect('__stationary' in scope).toBe(false)
})
