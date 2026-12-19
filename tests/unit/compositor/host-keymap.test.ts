import { describe, expect, test } from 'bun:test'
import { WorkerInType, WorkerOutType, type WorkerInMessage } from '../../../src/compositor'
import type { WaylandRuntimePort } from '../../../src/session/wayland'
import { KeyForwardResult, mapKeyboardCodeToEvdev, XkbModBit } from '../../../src/wm'
import { keyEvent, System, type Held } from '../wm/keyboards'
import {
  commitOf,
  createHostHarness,
  installHostGlobals,
  makeShmCommit,
  mapToplevel,
  WINDOW_ID,
} from './host-harness'
import { XkbReader } from './xkb-reader'

const CTRL: Held = { ctrl: true }

describe('the keymap that apps get', () => {
  installHostGlobals()

  /** An app that has the keyboard, and a session whose files wait for `makeFiles` if they are held. */
  async function openApp({ platform = System.Linux as 'linux' | 'mac', isHeld = false } = {}) {
    const keymaps = new Map<string, string>()
    const held: (() => void)[] = []
    const wait = () => {
      if (!isHeld) return Promise.resolve()
      return new Promise<void>((resolve) => held.push(resolve))
    }
    const createKeymap: WaylandRuntimePort['createKeymap'] = async (bytes) => {
      const handle = `keymap-${keymaps.size + 1}`
      keymaps.set(handle, new TextDecoder().decode(bytes))
      await wait()
      return handle
    }
    const shown: number[] = []
    const onCommitDone = (commitId: number) => shown.push(commitId)
    const h = createHostHarness({ createKeymap }, { platform, onCommitDone })
    const makeFiles = async () => {
      for (const resolve of held.splice(0)) resolve()
      await h.flush()
    }
    await makeFiles()
    await mapToplevel(h)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    await h.flush()
    h.posted.length = 0
    shown.length = 0
    const down = (code: string, key: string, held: Held = {}) =>
      h.host.handleKeyDown(keyEvent(platform, code, key, held) as KeyboardEvent)
    const up = (code: string, key: string, held: Held = {}) =>
      h.host.handleKeyUp(keyEvent(platform, code, key, held) as KeyboardEvent)
    return { h, keymaps, shown, makeFiles, down, up }
  }

  /** What an app makes of the presses in these messages, with the keymaps in between. */
  function charactersIn(
    posted: readonly WorkerInMessage[],
    keymaps: ReadonlyMap<string, string>,
  ): (string | null)[] {
    let reader = new XkbReader(keymaps.get('keymap-1')!)
    let masks = { depressed: 0, latched: 0, locked: 0, group: 0 }
    return posted.flatMap((message) => {
      if (message.type === WorkerInType.Keymap) reader = new XkbReader(keymaps.get(message.handle)!)
      if (message.type === WorkerInType.KeyboardModifiers) masks = message
      if (message.type !== WorkerInType.KeyboardKey || message.state === 0) return []
      return [reader.character(message.key, masks)]
    })
  }

  const typesOf = (posted: readonly WorkerInMessage[]) => posted.map(({ type }) => type)
  const CHANGE: WorkerInMessage['type'][] = [WorkerInType.Keymap]
  const PRESS: WorkerInMessage['type'][] = [
    WorkerInType.KeyboardModifiers,
    WorkerInType.KeyboardKey,
  ]
  const RELEASE = PRESS.toReversed()

  test('comes before anything that the user types', async () => {
    const h = createHostHarness()
    expect(typesOf(h.posted)).toEqual([WorkerInType.Init])
    await h.flush()
    const [, keymap] = h.posted
    expect(keymap).toMatchObject({ type: WorkerInType.Keymap, handle: 'keymap' })
    h.dispose()
  })

  test('changes ahead of the first press that it does not have, and not for the next', async () => {
    const { h, keymaps, down, up } = await openApp()
    down('KeyQ', 'a')
    up('KeyQ', 'a')
    down('KeyQ', 'a')
    await h.flush()
    expect(typesOf(h.posted)).toEqual(CHANGE.concat(PRESS, RELEASE, PRESS))
    expect(charactersIn(h.posted, keymaps)).toEqual(['a', 'a'])
    expect(keymaps.size).toBe(2)
    h.dispose()
  })

  test('holds back all that the user does while its file is made', async () => {
    const { h, keymaps, makeFiles, down, up } = await openApp({ isHeld: true })
    down('KeyQ', 'a')
    up('KeyQ', 'a')
    down('KeyW', 'z')
    h.host.handleWindowFocusChanged(null)
    expect(h.posted).toEqual([])
    await makeFiles()
    const types = typesOf(h.posted)
    expect(types.filter((type) => type === WorkerInType.Keymap)).toHaveLength(2)
    expect(types.at(-1)).toBe(WorkerInType.KeyboardLeave)
    expect(charactersIn(h.posted, keymaps)).toEqual(['a', 'z'])
    h.dispose()
  })

  test('lets the app draw on while its file is made', async () => {
    const { h, shown, makeFiles, down } = await openApp({ isHeld: true })
    down('KeyQ', 'a')
    for (let count = 1; count <= 3; count++) {
      h.deliver(commitOf(makeShmCommit(320, 240, { commitSeq: 1 + count })))
      await h.flush()
      expect(shown).toHaveLength(count)
    }
    expect(h.posted).toEqual([])
    await makeFiles()
    expect(typesOf(h.posted)).toEqual(CHANGE.concat(PRESS))
    h.dispose()
  })

  test('stays when its file cannot be made, and the press goes on', async () => {
    let calls = 0
    const createKeymap = async () => {
      if (++calls > 1) throw new Error('no space left')
      return 'keymap'
    }
    const h = createHostHarness({ createKeymap }, { platform: System.Linux })
    await mapToplevel(h)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    await h.flush()
    h.posted.length = 0
    h.host.handleKeyDown(keyEvent(System.Linux, 'KeyQ', 'a', {}) as KeyboardEvent)
    await h.flush()
    expect(typesOf(h.posted)).toEqual(PRESS)
    expect(h.errors).toEqual(['Apps got no keyboard layout: Error: no space left'])
    h.dispose()
  })

  test('has a character that a French Mac types with Option and Shift', async () => {
    const { h, keymaps, down } = await openApp({ platform: System.Mac })
    down('AltLeft', 'Alt', { third: true })
    down('ShiftLeft', 'Shift', { third: true, shift: true })
    down('Minus', ']', { third: true, shift: true })
    await h.flush()
    const masks = h.posted.findLast(({ type }) => type === WorkerInType.KeyboardModifiers)
    expect(masks).toMatchObject({ depressed: XkbModBit.Shift | XkbModBit.Mod5 })
    expect(charactersIn(h.posted, keymaps).at(-1)).toBe(']')
    h.dispose()
  })

  test('decides by its letters which key pastes', async () => {
    const { h, down, up } = await openApp()
    // Dvorak has `v` on the key right of the comma, and `k` on the `v` key.
    expect(down('KeyV', 'k', CTRL)).toBe(KeyForwardResult.Consumed)
    up('KeyV', 'k', CTRL)
    await h.flush()
    h.posted.length = 0
    expect(down('Period', 'v', CTRL)).toBe(KeyForwardResult.KeepDefault)
    const keys = () => h.posted.filter(({ type }) => type === WorkerInType.KeyboardKey)
    await Promise.resolve()
    expect(keys()).toEqual([])
    await h.flush()
    expect(keys()).toMatchObject([{ key: mapKeyboardCodeToEvdev('Period') }])
    h.dispose()
  })

  describe('in a text field', () => {
    async function openField() {
      const app = await openApp()
      const cursorRect = { x: 0, y: 0, width: 1, height: 18 }
      const event = { connectionGen: 1, surfaceId: 10, enabled: true, cursorRect }
      app.h.deliver({ type: WorkerOutType.TextInputState, event })
      app.h.posted.length = 0
      return app
    }

    test('has no part in an accent and its letter, which the browser puts together', async () => {
      const { h, down, up } = await openField()
      expect(down('BracketLeft', 'Dead')).toBe(KeyForwardResult.Ignored)
      expect(up('BracketLeft', 'Dead')).toBe(false)
      expect(down('ShiftLeft', 'Shift', { shift: true })).toBe(KeyForwardResult.Consumed)
      expect(down('KeyE', 'Ê', { shift: true })).toBe(KeyForwardResult.Ignored)
      expect(down('KeyR', 'R', { shift: true })).toBe(KeyForwardResult.Consumed)
      await h.flush()
      const types = new Set(typesOf(h.posted))
      expect(types).toEqual(new Set(PRESS))
      h.dispose()
    })

    test('still has a shortcut that follows a dead key', async () => {
      const { h, down } = await openField()
      down('BracketLeft', 'Dead')
      expect(down('KeyS', 's', CTRL)).toBe(KeyForwardResult.Consumed)
      h.dispose()
    })
  })
})
