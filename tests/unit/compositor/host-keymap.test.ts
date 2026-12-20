import { describe, expect, test } from 'bun:test'
import { WorkerInType, WorkerOutType, type WorkerInMessage } from '../../../src/compositor'
import type { WaylandRuntimePort } from '../../../src/session/wayland'
import { KeyForwardResult, mapKeyboardCodeToEvdev, XkbModBit } from '../../../src/wm'
import {
  ARABIC,
  DVORAK,
  FRENCH,
  GREEK,
  HEBREW,
  keyCodeOf,
  keyEvent,
  keyOf,
  keysOf,
  namesLetter,
  RUSSIAN,
  shortcutKeyboardOf,
  shortcutKeyOf,
  shortcutKeysOf,
  System,
  US,
  US_LETTER_KEYS,
  type Held,
  type Keyboard,
} from '../wm/keyboards'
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
    first = 'keymap-1',
  ): (string | null)[] {
    let reader = new XkbReader(keymaps.get(first)!)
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
    const startup: WorkerInMessage['type'][] = [WorkerInType.Init, WorkerInType.PageVisibility]
    expect(typesOf(h.posted)).toEqual(startup)
    await h.flush()
    expect(typesOf(h.posted)).toEqual(startup.concat(CHANGE))
    expect(h.posted.at(-1)).toMatchObject({ type: WorkerInType.Keymap, handle: 'keymap' })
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

  describe('whose file cannot be made', () => {
    /** Types `a` on a French keyboard, for each of the files that fail in between. */
    async function typeWhileFailing(failing: readonly number[], presses: number) {
      const keymaps = new Map<string, string>()
      let calls = 0
      const createKeymap = async (bytes: Uint8Array) => {
        if (failing.includes(++calls)) throw new Error('no space left')
        keymaps.set(`keymap-${calls}`, new TextDecoder().decode(bytes))
        return `keymap-${calls}`
      }
      const h = createHostHarness({ createKeymap }, { platform: System.Linux })
      await mapToplevel(h)
      h.host.handleWindowFocusChanged(WINDOW_ID)
      const got: (string | null)[] = []
      for (let press = 0; press < presses; press++) {
        h.host.handleKeyDown(keyEvent(System.Linux, 'KeyQ', 'a', {}) as KeyboardEvent)
        h.host.handleKeyUp(keyEvent(System.Linux, 'KeyQ', 'a', {}) as KeyboardEvent)
        await h.flush()
        const first = h.posted.find((message) => message.type === WorkerInType.Keymap)
        if (first) got.push(charactersIn(h.posted, keymaps, first.handle).at(-1)!)
      }
      h.dispose()
      return { got, calls, errors: h.errors }
    }
    const ERROR = 'Apps got no keyboard layout: Error: no space left'

    test('lets the press go on, and the next one tries again', async () => {
      const once = await typeWhileFailing([2], 3)
      expect(once).toEqual({ got: ['q', 'a', 'a'], calls: 3, errors: [ERROR] })
      const twice = await typeWhileFailing([2, 3], 4)
      expect(twice).toEqual({ got: ['q', 'q', 'a', 'a'], calls: 4, errors: [ERROR, ERROR] })
    })

    test('is made with the first press if it was the first one', async () => {
      const { got, calls } = await typeWhileFailing([1], 2)
      expect({ got, calls }).toEqual({ got: ['a', 'a'], calls: 2 })
    })

    test('is not made again if a later one is on its way or there', async () => {
      const files: { resolve: (handle: string) => void; reject: (error: Error) => void }[] = []
      const createKeymap = () =>
        new Promise<string>((resolve, reject) => files.push({ resolve, reject }))
      const h = createHostHarness({ createKeymap }, { platform: System.Linux })
      files[0]!.resolve('first')
      await mapToplevel(h)
      h.host.handleWindowFocusChanged(WINDOW_ID)
      const down = (code: string, key: string) =>
        h.host.handleKeyDown(keyEvent(System.Linux, code, key, {}) as KeyboardEvent)
      down('KeyQ', 'a')
      down('KeyW', 'z')
      files[1]!.reject(new Error('no space left'))
      await h.flush()
      down('KeyE', 'e')
      files[2]!.resolve('third')
      await h.flush()
      down('KeyR', 'r')
      await h.flush()
      expect(files).toHaveLength(3)
      const handles = h.posted.flatMap((message) =>
        message.type === WorkerInType.Keymap ? [message.handle] : [],
      )
      expect(handles).toEqual(['first', 'third'])
      h.dispose()
    })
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

  describe('leaves the browser the shortcuts that it acts on', () => {
    const KEPT = new Set(['c', 'v', 'x', 't', 'w', 'r', 'l', 'n'])
    const SHORTCUTS: readonly Held[] = [CTRL, { ctrl: true, shift: true }, { meta: true }]

    async function openAppFor(first: Keyboard, platform: 'linux' | 'mac') {
      const { h, keymaps } = await openApp({ platform })
      let keyboard = first
      let keymap = 'keymap-1'
      const changeTo = (next: Keyboard) => {
        keyboard = next
      }
      const press = (code: string, key: string, held: Held) => {
        const event = keyEvent(platform, code, key, held, keyCodeOf(keyboard, platform, code, key))
        const result = h.host.handleKeyDown(event as KeyboardEvent)
        h.host.handleKeyUp(event as KeyboardEvent)
        return result
      }
      /** What the app made of everything since the last call. */
      const read = async () => {
        await h.flush()
        const posted = h.posted.splice(0)
        const got = charactersIn(posted, keymaps, keymap)
        const change = posted.findLast(({ type }) => type === WorkerInType.Keymap)
        if (change?.type === WorkerInType.Keymap) keymap = change.handle
        return got
      }
      const type = async (code: string) => {
        press(code, keyOf(keyboard, platform, code, {})!, {})
        await read()
      }
      const expectShortcut = async (code: string, held: Held) => {
        const result = press(code, shortcutKeyOf(keyboard, platform, code, held), held)
        const got = await read()
        const latin = shortcutKeyboardOf(keyboard)
        const isKept = KEPT.has(keyOf(latin, platform, code, {})!)
        expect({ code, held, got, result }).toEqual({
          code,
          held,
          got: [keyOf(latin, platform, code, held)],
          result: isKept ? KeyForwardResult.KeepDefault : KeyForwardResult.Consumed,
        })
      }
      return { h, changeTo, type, expectShortcut }
    }

    const LAYOUTS = [US, HEBREW, RUSSIAN, GREEK, ARABIC, FRENCH, DVORAK]
    const users = LAYOUTS.flatMap((keyboard) =>
      [System.Linux, System.Mac].map((platform) => ({ keyboard, platform })),
    )
    for (const { keyboard, platform } of users) {
      const shortcutsWith = (codes: readonly string[]) =>
        codes.flatMap((code) => SHORTCUTS.map((held) => ({ code, held })))

      test(`with a ${keyboard.name} keyboard on ${platform}`, async () => {
        const { h, type, expectShortcut } = await openAppFor(keyboard, platform)
        for (const { code, held } of shortcutsWith(shortcutKeysOf(keyboard))) {
          if (namesLetter(keyboard, platform, code, held)) await expectShortcut(code, held)
        }
        for (const code of US_LETTER_KEYS) await type(code)
        for (const { code, held } of shortcutsWith(US_LETTER_KEYS)) await expectShortcut(code, held)
        h.dispose()
      })
    }

    const pairs = LAYOUTS.flatMap((from) =>
      LAYOUTS.filter((to) => to !== from).map((to) => ({ from, to })),
    )
    test.each(pairs)('after a change from $from.name to $to.name', async ({ from, to }) => {
      const { h, changeTo, type, expectShortcut } = await openAppFor(from, System.Linux)
      for (const code of ['KeyV', 'KeyE']) await type(code)
      changeTo(to)
      const letters = shortcutKeyboardOf(to)
      const paste = keysOf(letters).find((code) => keyOf(letters, System.Linux, code, {}) === 'v')!
      for (const code of [paste, 'KeyQ', 'KeyW', 'KeyM', 'KeyZ']) {
        for (const held of [CTRL, { ctrl: true, shift: true }]) await expectShortcut(code, held)
      }
      h.dispose()
    })
  })

  describe('in a text field', () => {
    async function openField() {
      const app = await openApp()
      const cursorRect = { x: 0, y: 0, width: 1, height: 18 }
      const event = { connectionGen: 1, surfaceId: 10, enabled: true, cursorRect }
      app.h.deliver({
        type: WorkerOutType.TextInputState,
        event,
        surfaceIncarnation: 1,
        focusGen: 1,
      })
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
