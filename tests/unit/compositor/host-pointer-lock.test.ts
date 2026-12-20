import { describe, expect, test } from 'bun:test'
import { PointerLockOutcome } from '../../../src/compositor'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerInMessage,
} from '../../../src/compositor/worker-protocol'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import { keyEvent, System } from '../wm/keyboards'
import {
  createHostHarness,
  installHostGlobals,
  mapToplevel,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'
import { setupMultiDesktopHostEnv } from './multi-output-helpers'

const LOCK = { connectionGen: 1, token: 1, surfaceId: 10, surfaceIncarnation: 1 }
const INSIDE = { clientX: 32, clientY: 32 }
const KEY_PRESS: WorkerInMessage['type'][] = [
  WorkerInType.KeyboardModifiers,
  WorkerInType.KeyboardKey,
]

function stubSidePointerLock(
  sideDoc: FakeElement['ownerDocument'],
  canvas: FakeElement,
  deferred = false,
) {
  let exits = 0
  let pending: PromiseWithResolvers<void> | null = null
  const exitPointerLock = () => {
    exits++
    sideDoc.pointerLockElement = null
    sideDoc.body.dispatchEvent(new FakeEvent('pointerlockchange'))
  }
  const grant = () => {
    sideDoc.pointerLockElement = canvas
    sideDoc.body.dispatchEvent(new FakeEvent('pointerlockchange'))
    pending?.resolve()
  }
  const requestPointerLock = () => {
    if (!deferred) {
      grant()
      return Promise.resolve()
    }
    pending = Promise.withResolvers<void>()
    return pending.promise
  }
  Object.assign(sideDoc, { exitPointerLock })
  Object.assign(canvas, { requestPointerLock })
  return { exits: () => exits, grant }
}

async function mountWindowOnSideDesktop(
  env: ReturnType<typeof setupMultiDesktopHostEnv>,
  deferred = false,
) {
  await env.mapShmWindow(320, 240)
  expect(await env.host.moveWindowToDocument(WINDOW_ID, env.asSideDoc)).toBe(true)
  const root = env.mounts.get(WINDOW_ID) as unknown as FakeElement
  env.sideDoc.body.append(root)
  const canvasB = root.children[0]!
  expect(canvasB.ownerDocument).toBe(env.sideDoc)
  return { canvasB, sideLock: stubSidePointerLock(env.sideDoc, canvasB, deferred) }
}

describe('A window with a locked pointer', () => {
  installHostGlobals()

  /** Opens the window, and locks the pointer in it as the browser does. */
  async function lockPointer(h: HostHarness) {
    await mapToplevel(h)
    const root = h.mounts.get(WINDOW_ID) as unknown as FakeElement
    const canvas = root.children[0]!
    const doc = h.overlay.ownerDocument as unknown as FakeElement['ownerDocument']
    const requestPointerLock = async () => {
      doc.pointerLockElement = canvas
    }
    const endLock = () => {
      doc.pointerLockElement = null
    }
    Object.assign(canvas, { requestPointerLock })
    Object.assign(doc, { exitPointerLock: endLock })
    canvas.dispatchEvent(new FakeEvent('pointerover', INSIDE))
    h.deliver({ type: WorkerOutType.PointerLockRequest, ...LOCK })
    await h.flush()
    expect(h.posted.at(-1)).toMatchObject({ outcome: PointerLockOutcome.Locked })
    h.posted.length = 0
    return { root, canvas, endLock }
  }

  test('reports the end of the lock before input that the browser sends ahead of it', async () => {
    const h = createHostHarness()
    const { root, canvas, endLock } = await lockPointer(h)
    endLock()
    root.dispatchEvent(new FakeEvent('pointerleave', INSIDE))
    canvas.dispatchEvent(new FakeEvent('pointerover', INSIDE))
    expect(h.posted).toEqual([
      expect.objectContaining({
        type: WorkerInType.PointerLockOutcome,
        token: LOCK.token,
        outcome: PointerLockOutcome.Released,
      }),
      expect.objectContaining({ type: WorkerInType.PointerLeave }),
      expect.objectContaining({ type: WorkerInType.PointerEnter }),
    ])
    h.dispose()
  })

  test('keeps release ahead of pointer input while the next keyboard layout is pending', async () => {
    const layout = Promise.withResolvers<string>()
    let keymap = Promise.resolve('initial')
    const h = createHostHarness({ createKeymap: () => keymap }, { platform: System.Linux })
    const { root, canvas, endLock } = await lockPointer(h)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    h.posted.length = 0
    keymap = layout.promise
    h.host.handleKeyDown(keyEvent(System.Linux, 'KeyQ', 'a', {}) as KeyboardEvent)
    endLock()
    root.dispatchEvent(new FakeEvent('pointerleave', INSIDE))
    canvas.dispatchEvent(new FakeEvent('pointerover', INSIDE))
    expect(h.posted).toEqual([])

    layout.resolve('french')
    await h.flush()
    expect(h.posted.map(({ type }) => type)).toEqual([
      WorkerInType.Keymap,
      WorkerInType.KeyboardModifiers,
      WorkerInType.KeyboardKey,
      WorkerInType.PointerLockOutcome,
      WorkerInType.PointerLeave,
      WorkerInType.PointerEnter,
    ])
    expect(h.posted).toContainEqual(
      expect.objectContaining({ token: LOCK.token, outcome: PointerLockOutcome.Released }),
    )
    h.dispose()
  })

  test('keeps Escape after the click and before focus leaves while a keymap is pending', async () => {
    const layout = Promise.withResolvers<string>()
    let keymap = Promise.resolve('initial')
    const h = createHostHarness({ createKeymap: () => keymap }, { platform: System.Linux })
    await mapToplevel(h)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    const root = h.mounts.get(WINDOW_ID) as unknown as FakeElement
    const canvas = root.children[0]!
    h.posted.length = 0

    keymap = layout.promise
    h.host.handleKeyDown(keyEvent(System.Linux, 'KeyQ', 'a', {}) as KeyboardEvent)
    canvas.dispatchEvent(new FakeEvent('pointerdown', INSIDE))
    h.host.handleKeyDown(keyEvent(System.Linux, 'Escape', 'Escape', {}) as KeyboardEvent)
    h.host.handleWindowFocusChanged(null)
    expect(h.posted).toEqual([])

    layout.resolve('french')
    await h.flush()
    const types = h.posted.map(({ type }) => type)
    const change: WorkerInMessage['type'][] = [WorkerInType.Keymap]
    expect(types).toEqual(
      change.concat(
        KEY_PRESS,
        WorkerInType.PointerEnter,
        WorkerInType.PointerButton,
        WorkerInType.PointerLockEscape,
        KEY_PRESS,
        WorkerInType.CancelSelectionTransfers,
        WorkerInType.KeyboardKey,
        WorkerInType.KeyboardKey,
        WorkerInType.KeyboardModifiers,
        WorkerInType.KeyboardLeave,
      ),
    )
    expect(h.posted).toContainEqual({
      type: WorkerInType.PointerLockEscape,
      connectionGen: LOCK.connectionGen,
    })
    h.dispose()
  })

  const presses: { key: string; code: string; types: WorkerInMessage['type'][] }[] = [
    { key: 'Escape', code: 'Escape', types: [WorkerInType.PointerLockEscape, ...KEY_PRESS] },
    { key: 'Escape', code: 'CapsLock', types: [WorkerInType.PointerLockEscape, ...KEY_PRESS] },
    { key: 'a', code: 'KeyA', types: KEY_PRESS },
  ]
  test.each(presses)(
    'hears of Escape before the key itself: $key on $code',
    async ({ key, code, types }) => {
      const h = createHostHarness()
      await lockPointer(h)
      h.host.handleWindowFocusChanged(WINDOW_ID)
      h.posted.length = 0
      h.host.handleKeyDown(keyEvent(System.Linux, code, key, {}) as KeyboardEvent)
      expect(h.posted.map((message) => message.type)).toEqual(types)
      h.dispose()
    },
  )

  test('does not end the lock when there is input in it', async () => {
    const h = createHostHarness()
    const { canvas } = await lockPointer(h)
    canvas.dispatchEvent(new FakeEvent('pointermove', INSIDE))
    expect(h.posted).toEqual([expect.objectContaining({ type: WorkerInType.PointerMotion })])
    h.dispose()
  })

  test('grants lock on desktop B, releases on Escape on B, and releases + cleans up when B retires while locked', async () => {
    const env = setupMultiDesktopHostEnv({ platform: System.Linux })
    try {
      const { canvasB, sideLock } = await mountWindowOnSideDesktop(env)

      // 1. Grant pointer lock on desktop B's canvas (Main remains unlocked).
      env.host.handleWindowFocusChanged(WINDOW_ID, true)
      env.posted.length = 0
      env.receive({ type: WorkerOutType.PointerLockRequest, ...LOCK })
      await env.flush()
      expect(env.mainDoc.pointerLockElement).toBeNull()
      expect(env.sideDoc.pointerLockElement).toBe(canvasB)
      expect(env.posted).toContainEqual(
        expect.objectContaining({
          type: WorkerInType.PointerLockOutcome,
          token: LOCK.token,
          outcome: PointerLockOutcome.Locked,
        }),
      )

      // 2. Escape on desktop B releases the lock and reports PointerLockEscape + Released.
      env.posted.length = 0
      env.host.handleKeyDown(keyEvent(System.Linux, 'Escape', 'Escape', {}) as KeyboardEvent)
      env.sideDoc.pointerLockElement = null
      env.sideDoc.body.dispatchEvent(new FakeEvent('pointerlockchange'))
      expect(env.posted).toContainEqual({
        type: WorkerInType.PointerLockEscape,
        connectionGen: LOCK.connectionGen,
      })
      expect(env.posted).toContainEqual(
        expect.objectContaining({
          type: WorkerInType.PointerLockOutcome,
          token: LOCK.token,
          outcome: PointerLockOutcome.Released,
        }),
      )

      const sideLocked = () => env.sideDoc.pointerLockElement
      // 3. Re-lock on desktop B, then retire B -> exits lock, reports Released, cleans up listeners.
      const lock2 = { ...LOCK, token: 2 }
      env.posted.length = 0
      env.receive({ type: WorkerOutType.PointerLockRequest, ...lock2 })
      await env.flush()
      expect(sideLocked()).toBe(canvasB)
      expect(env.sideDoc.body.listenerCount('pointerlockchange')).toBe(1)

      env.posted.length = 0
      env.sideAbort.abort()
      expect(sideLock.exits()).toBe(1)
      expect(env.sideDoc.body.listenerCount('pointerlockchange')).toBe(0)
      expect(env.sideDoc.body.listenerCount('pointerlockerror')).toBe(0)
      expect(env.posted).toContainEqual(
        expect.objectContaining({
          type: WorkerInType.PointerLockOutcome,
          token: lock2.token,
          outcome: PointerLockOutcome.Released,
        }),
      )
    } finally {
      env.dispose()
    }
  })

  test('exits a deferred pointer-lock grant when desktop B retires before the grant resolves', async () => {
    const env = setupMultiDesktopHostEnv({ platform: System.Linux })
    try {
      const { sideLock: deferred } = await mountWindowOnSideDesktop(env, true)

      env.posted.length = 0
      env.receive({ type: WorkerOutType.PointerLockRequest, ...LOCK })
      expect(env.sideDoc.body.listenerCount('pointerlockchange')).toBe(1)

      env.sideAbort.abort()
      expect(deferred.exits()).toBe(0)
      expect(env.sideDoc.body.listenerCount('pointerlockchange')).toBe(0)
      expect(env.sideDoc.body.listenerCount('pointerlockerror')).toBe(0)
      expect(env.posted).toEqual([
        expect.objectContaining({
          type: WorkerInType.PointerLockOutcome,
          token: LOCK.token,
          outcome: PointerLockOutcome.Failed,
        }),
      ])

      deferred.grant()
      await env.flush()
      expect(deferred.exits()).toBe(1)
      expect(env.sideDoc.pointerLockElement).toBeNull()
      expect(env.posted).toHaveLength(1)
      expect(env.sideDoc.body.listenerCount('pointerlockchange')).toBe(0)
      expect(env.sideDoc.body.listenerCount('pointerlockerror')).toBe(0)
    } finally {
      env.dispose()
    }
  })
})
