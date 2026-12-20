import { describe, expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { PointerLockOutcome, type PointerLockOutcomeValue } from '../../../src/compositor'
import {
  eventMicroseconds,
  PointerLockController,
  type PointerLockDocument,
  type PointerLockElement,
} from '../../../src/compositor/pointer-lock'

type LockBehavior =
  | 'grant'
  | 'unsupported-then-grant'
  | 'deny'
  | 'error-event'
  | 'hang'
  | 'manual'
  | 'sync-unsupported-legacy'
  | 'legacy-silent'

const unsupported = () => new DOMException('raw input unavailable', 'NotSupportedError')

const wrapForeignPromise = runInNewContext(
  '(source) => new Promise((resolve, reject) => source.then(resolve, reject))',
) as <T>(source: Promise<T>) => Promise<T>

function createForeignNotSupportedError(): Error {
  return runInNewContext(
    "Object.assign(new Error('raw input unavailable'), { name: 'NotSupportedError' })",
  ) as Error
}

function createCrossRealmFallbackElement(doc: FakeDocument) {
  const calls: (boolean | undefined)[] = []
  const element: PointerLockElement = {
    ownerDocument: doc,
    requestPointerLock(options?: { readonly unadjustedMovement?: boolean }): Promise<void> {
      calls.push(options?.unadjustedMovement)
      if (options?.unadjustedMovement) {
        setTimeout(() => doc.fireError(), 0)
        const foreignError = createForeignNotSupportedError()
        expect(foreignError instanceof DOMException).toBe(false)
        const foreign = wrapForeignPromise(Promise.reject(foreignError))
        expect(foreign instanceof Promise).toBe(false)
        return foreign
      }
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(() => {
        doc.setLock(element as unknown as FakeElement)
        resolve()
      }, 5)
      const foreign = wrapForeignPromise(promise)
      expect(foreign instanceof Promise).toBe(false)
      return foreign
    },
  }
  return { element, calls }
}

class FakeDocument implements PointerLockDocument {
  pointerLockElement: Element | null = null
  exits = 0
  readonly #listeners = new Map<string, Set<() => void>>()

  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void {
    const signal = options?.signal
    if (signal?.aborted) return
    let set = this.#listeners.get(type)
    if (!set) {
      set = new Set()
      this.#listeners.set(type, set)
    }
    set.add(listener)
    signal?.addEventListener('abort', () => set.delete(listener), { once: true })
  }

  listenerCount(type: string): number {
    return this.#listeners.get(type)?.size ?? 0
  }

  exitPointerLock(): void {
    this.exits++
    this.setLock(null)
  }

  setLock(element: FakeElement | null): void {
    this.pointerLockElement = element as unknown as Element | null
    for (const listener of Array.from(this.#listeners.get('pointerlockchange') ?? [])) listener()
  }

  fireError(): void {
    for (const listener of Array.from(this.#listeners.get('pointerlockerror') ?? [])) listener()
  }
}

class FakeElement implements PointerLockElement {
  readonly calls: (boolean | undefined)[] = []
  grant: () => void = () => {}
  reject: (error: DOMException) => void = () => {}

  constructor(
    readonly doc: FakeDocument,
    readonly behavior: LockBehavior,
  ) {}

  get ownerDocument(): PointerLockDocument {
    return this.doc
  }

  requestPointerLock(options?: { readonly unadjustedMovement?: boolean }): Promise<void> | void {
    this.calls.push(options?.unadjustedMovement)
    if (this.behavior === 'unsupported-then-grant' && options?.unadjustedMovement) {
      // Chromium and Firefox also fire pointerlockerror for the rejected request, after the
      // caller has already issued the plain fallback.
      setTimeout(() => this.doc.fireError(), 0)
      return Promise.reject(unsupported())
    }
    if (this.behavior === 'sync-unsupported-legacy') {
      if (options?.unadjustedMovement) throw unsupported()
      queueMicrotask(() => this.doc.fireError())
      return
    }
    if (this.behavior === 'manual') return this.#manual()
    // A legacy engine whose grant the test delivers with `doc.setLock`.
    if (this.behavior === 'legacy-silent') return
    if (this.behavior === 'deny') {
      return Promise.reject(new DOMException('no activation', 'NotAllowedError'))
    }
    if (this.behavior === 'error-event') {
      // Legacy engines return nothing and report only through events.
      queueMicrotask(() => this.doc.fireError())
      return
    }
    if (this.behavior === 'unsupported-then-grant') {
      return new Promise((resolve) =>
        setTimeout(() => {
          this.doc.setLock(this)
          resolve()
        }, 5),
      )
    }
    if (this.behavior === 'hang') {
      return new Promise((resolve) => {
        this.grant = () => {
          this.doc.setLock(this)
          resolve()
        }
      })
    }
    this.doc.setLock(this)
    return Promise.resolve()
  }

  /** Settles only when the test calls `grant` or `reject`. */
  #manual(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.grant = () => {
        this.doc.setLock(this)
        resolve()
      }
      this.reject = reject
    })
  }
}

function harness() {
  const doc = new FakeDocument()
  const reports: [number, number, PointerLockOutcomeValue][] = []
  const abort = new AbortController()
  const controller = new PointerLockController(
    doc,
    (target, outcome) => reports.push([target.connectionGen, target.token, outcome]),
    abort.signal,
  )
  return { doc, reports, controller }
}

const target = (connectionGen: number, token: number) => ({
  connectionGen,
  token,
  surfaceId: 10,
  surfaceIncarnation: 1,
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('PointerLockController', () => {
  test('requests unadjusted movement first and falls back to a plain lock', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'unsupported-then-grant')
    h.controller.request(target(1, 7), element)
    await settle()
    expect(element.calls).toStrictEqual([true, undefined])
    expect(h.reports).toEqual([[1, 7, PointerLockOutcome.Locked]])
    expect(h.controller.isLockedTo(element)).toBe(true)
  })

  test('reports a denied request and a pointerlockerror as failures', async () => {
    const h = harness()
    h.controller.request(target(1, 1), new FakeElement(h.doc, 'deny'))
    h.controller.request(target(1, 2), undefined)
    await settle()
    h.controller.request(target(1, 3), new FakeElement(h.doc, 'error-event'))
    await settle()
    expect(h.reports).toEqual([
      [1, 2, PointerLockOutcome.Failed],
      [1, 1, PointerLockOutcome.Failed],
      [1, 3, PointerLockOutcome.Failed],
    ])
  })

  test('reports Released when the browser ends the lock (Escape, blur, removal)', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'grant')
    h.controller.request(target(2, 5), element)
    await settle()
    h.doc.setLock(null)
    expect(h.reports).toEqual([
      [2, 5, PointerLockOutcome.Locked],
      [2, 5, PointerLockOutcome.Released],
    ])
    expect(h.controller.activeTarget).toBeNull()
  })

  test('cancel exits only its own lock and reports nothing back', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'grant')
    h.controller.request(target(3, 9), element)
    await settle()
    h.controller.cancel(3, 8)
    h.controller.releaseConnection(4)
    expect(h.doc.exits).toBe(0)
    h.controller.cancel(3, 9)
    expect(h.doc.exits).toBe(1)
    expect(h.reports).toEqual([[3, 9, PointerLockOutcome.Locked]])
  })

  test('a lock granted after cancellation is exited immediately', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'hang')
    h.controller.request(target(5, 1), element)
    h.controller.releaseConnection(5)
    element.grant()
    await settle()
    expect(h.doc.exits).toBe(1)
    expect(h.reports).toEqual([])
  })

  test('dispose exits the held lock', async () => {
    const h = harness()
    h.controller.request(target(6, 1), new FakeElement(h.doc, 'grant'))
    await settle()
    h.controller.dispose()
    expect(h.doc.exits).toBe(1)
    expect(h.reports).toEqual([[6, 1, PointerLockOutcome.Locked]])
  })

  test('a superseded attempt neither falls back nor keeps a late grant', async () => {
    const h = harness()
    const first = new FakeElement(h.doc, 'manual')
    const second = new FakeElement(h.doc, 'manual')
    h.controller.request(target(1, 1), first)
    h.controller.request(target(1, 2), second)
    first.reject(unsupported())
    await settle()
    expect(first.calls).toStrictEqual([true])

    const third = new FakeElement(h.doc, 'manual')
    h.controller.request(target(1, 3), third)
    second.grant()
    await settle()
    expect(h.doc.exits).toBe(1)
    expect(h.doc.pointerLockElement).toBeNull()
    third.grant()
    await settle()
    expect(h.reports).toEqual([
      [1, 1, PointerLockOutcome.Failed],
      [1, 2, PointerLockOutcome.Failed],
      [1, 3, PointerLockOutcome.Locked],
    ])
    expect(h.controller.isLockedTo(third)).toBe(true)
  })

  test('detaching exits a grant before its change event or promise arrives', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'manual')
    h.controller.request(target(7, 1), element)
    h.doc.pointerLockElement = element as unknown as Element
    h.controller.releaseAll()
    expect(h.doc.pointerLockElement).toBeNull()
    element.reject(new DOMException('Cancelled'))
    await settle()
    expect(h.reports).toEqual([])
  })

  test('a legacy error for a cancelled request leaves the next one alive', () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'legacy-silent')
    h.controller.request(target(7, 1), element)
    h.controller.releaseAll()
    h.controller.request(target(7, 2), element)
    h.doc.fireError()
    h.doc.setLock(element)
    expect(h.reports).toEqual([[7, 2, PointerLockOutcome.Locked]])
  })

  test('a stale grant cannot activate a new request on the retained canvas', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'manual')
    h.controller.request(target(7, 1), element)
    const grantFirst = element.grant
    h.controller.releaseAll()
    h.controller.request(target(7, 2), element)
    grantFirst()
    await settle()
    expect(h.doc.pointerLockElement).toBeNull()
    expect(h.reports).toEqual([])
    element.grant()
    await settle()
    expect(h.reports).toEqual([[7, 2, PointerLockOutcome.Locked]])
  })

  test('a late grant to an abandoned attempt is exited after its replacement fails', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'manual')
    h.controller.request(target(7, 1), element)
    const grantFirst = element.grant
    h.controller.cancel(7, 1)
    h.controller.request(target(7, 2), element)
    element.reject(new DOMException('no activation', 'NotAllowedError'))
    await settle()
    grantFirst()
    await settle()
    expect(h.doc.exits).toBe(1)
    expect(h.doc.pointerLockElement).toBeNull()
    expect(h.reports).toEqual([[7, 2, PointerLockOutcome.Failed]])
  })

  test('each late grant to one of several abandoned attempts is exited', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'manual')
    h.controller.request(target(8, 1), element)
    const grantFirst = element.grant
    h.controller.cancel(8, 1)
    h.controller.request(target(8, 2), element)
    const grantSecond = element.grant
    h.controller.cancel(8, 2)
    grantFirst()
    await settle()
    grantSecond()
    await settle()
    expect(h.doc.exits).toBe(2)
    expect(h.doc.pointerLockElement).toBeNull()
    expect(h.reports).toEqual([])
  })

  test('each late legacy grant to one of several abandoned attempts is exited', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'legacy-silent')
    h.controller.request(target(9, 1), element)
    h.controller.cancel(9, 1)
    h.controller.request(target(9, 2), element)
    h.controller.cancel(9, 2)
    await settle()
    h.doc.setLock(element)
    h.doc.setLock(element)
    expect(h.doc.exits).toBe(2)
    expect(h.doc.pointerLockElement).toBeNull()
  })

  test('cancel and dispose before the NotSupportedError fallback skip it', async () => {
    const h = harness()
    const cancelled = new FakeElement(h.doc, 'manual')
    h.controller.request(target(2, 1), cancelled)
    h.controller.cancel(2, 1)
    cancelled.reject(unsupported())
    await settle()
    expect(cancelled.calls).toStrictEqual([true])

    const disposed = new FakeElement(h.doc, 'manual')
    h.controller.request(target(2, 2), disposed)
    h.controller.dispose()
    disposed.reject(unsupported())
    await settle()
    expect(disposed.calls).toStrictEqual([true])
    expect(h.reports).toEqual([])
  })

  test('a synchronous NotSupportedError still lets a legacy fallback fail by event', async () => {
    const h = harness()
    h.controller.request(target(3, 1), new FakeElement(h.doc, 'sync-unsupported-legacy'))
    await settle()
    expect(h.reports).toEqual([[3, 1, PointerLockOutcome.Failed]])
  })

  test('a new grant on the locked element releases the previous owner first', async () => {
    const h = harness()
    const element = new FakeElement(h.doc, 'grant')
    h.controller.request(target(4, 1), element)
    h.controller.request(target(4, 2), element)
    await settle()
    expect(h.reports).toEqual([
      [4, 1, PointerLockOutcome.Locked],
      [4, 1, PointerLockOutcome.Released],
      [4, 2, PointerLockOutcome.Locked],
    ])
    expect(h.controller.activeTarget?.token).toBe(2)
  })

  test('converts event timestamps to whole microseconds', () => {
    expect(eventMicroseconds(1234.5678)).toBe(1_234_568)
  })

  test('observes and releases pointer locks on secondary documents and cleans up on retirement', async () => {
    const h = harness()
    const docB = new FakeDocument()
    const elB = new FakeElement(docB, 'grant')

    h.controller.request(target(10, 1), elB)
    await settle()
    expect(h.reports).toEqual([[10, 1, PointerLockOutcome.Locked]])
    expect(h.controller.isLockedTo(elB)).toBe(true)
    expect(h.doc.pointerLockElement).toBeNull()
    expect(docB.pointerLockElement).toBe(elB as unknown as Element)
    expect(docB.listenerCount('pointerlockchange')).toBe(1)

    // Unlock on doc B reports Released back to the worker.
    docB.setLock(null)
    expect(h.reports).toEqual([
      [10, 1, PointerLockOutcome.Locked],
      [10, 1, PointerLockOutcome.Released],
    ])
    expect(h.controller.isLockedTo(elB)).toBe(false)

    // Lock again on doc B, then retire doc B -> exits lock, reports Released, detaches listeners.
    h.controller.request(target(10, 2), elB)
    await settle()
    expect(h.controller.isLockedTo(elB)).toBe(true)
    h.controller.retireDocument(docB)
    expect(docB.exits).toBe(1)
    expect(docB.listenerCount('pointerlockchange')).toBe(0)
    expect(docB.listenerCount('pointerlockerror')).toBe(0)
    expect(h.controller.activeTarget).toBeNull()
    expect(h.reports).toEqual([
      [10, 1, PointerLockOutcome.Locked],
      [10, 1, PointerLockOutcome.Released],
      [10, 2, PointerLockOutcome.Locked],
      [10, 2, PointerLockOutcome.Released],
    ])
  })

  test('exits a late deferred pointer-lock grant on a retired document without retaining listeners', async () => {
    const h = harness()
    const docB = new FakeDocument()
    const elB = new FakeElement(docB, 'manual')

    h.controller.request(target(10, 3), elB)
    expect(docB.listenerCount('pointerlockchange')).toBe(1)

    h.controller.retireDocument(docB)
    expect(h.reports).toEqual([[10, 3, PointerLockOutcome.Failed]])
    expect(docB.exits).toBe(0)
    expect(docB.listenerCount('pointerlockchange')).toBe(0)
    expect(docB.listenerCount('pointerlockerror')).toBe(0)

    elB.grant()
    await settle()
    expect(docB.exits).toBe(1)
    expect(docB.pointerLockElement).toBeNull()
    expect(h.reports).toEqual([[10, 3, PointerLockOutcome.Failed]])
    expect(docB.listenerCount('pointerlockchange')).toBe(0)
    expect(docB.listenerCount('pointerlockerror')).toBe(0)
  })

  test('exits a late deferred pointer-lock grant when releaseElement precedes retireDocument', async () => {
    const h = harness()
    const docB = new FakeDocument()
    const elB = new FakeElement(docB, 'manual')

    h.controller.request(target(10, 4), elB)
    h.controller.releaseElement(elB)
    h.controller.retireDocument(docB)
    expect(h.reports).toEqual([[10, 4, PointerLockOutcome.Failed]])
    expect(docB.exits).toBe(0)

    elB.grant()
    await settle()
    expect(docB.exits).toBe(1)
    expect(docB.pointerLockElement).toBeNull()
    expect(h.reports).toEqual([[10, 4, PointerLockOutcome.Failed]])
    expect(docB.listenerCount('pointerlockchange')).toBe(0)
    expect(docB.listenerCount('pointerlockerror')).toBe(0)
  })

  test('falls back across JS realms when requestPointerLock returns a foreign thenable and NotSupportedError', async () => {
    const h = harness()
    const docB = new FakeDocument()
    const { element, calls } = createCrossRealmFallbackElement(docB)

    h.controller.request(target(11, 1), element)
    await settle()

    expect(calls).toStrictEqual([true, undefined])
    expect(h.reports).toEqual([[11, 1, PointerLockOutcome.Locked]])
    expect(h.controller.isLockedTo(element)).toBe(true)
    expect(docB.exits).toBe(0)
    expect(docB.pointerLockElement).toBe(element as unknown as Element)
  })
})
