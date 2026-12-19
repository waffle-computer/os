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

const LOCK = { connectionGen: 1, token: 1, surfaceId: 10, surfaceIncarnation: 1 }
const INSIDE = { clientX: 32, clientY: 32 }
const KEY_PRESS: WorkerInMessage['type'][] = [
  WorkerInType.KeyboardModifiers,
  WorkerInType.KeyboardKey,
]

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
})
