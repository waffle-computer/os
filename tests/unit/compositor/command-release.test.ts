import { beforeEach, describe, expect, test } from 'bun:test'
import { mapKeyboardCodeToEvdev } from '../../../src/wm'
import { FakeEvent, type FakeEventInit } from '../wm/fake-dom'
import { System } from '../wm/keyboards'
import { clientGets } from './input-events'
import { installPage, layer } from './page-harness'
import { draw, getKeyboard, Id, WIDE } from './worker-client'

const COMMAND = { metaKey: true }
const SHIFT_MASK = 1
const COMMAND_MASK = 64

const up = (code: string) => `key ${mapKeyboardCodeToEvdev(code)} up`
const down = (code: string) => `key ${mapKeyboardCodeToEvdev(code)} down`
const modifiers = (mask: number) => `modifiers ${mask}`
/** A press that is over at once, so that the app does not repeat it. */
const once = (code: string, mask = COMMAND_MASK) => [modifiers(mask), down(code), up(code)]

/** The focused window of a client, whose keys come from the browser of this system. */
function installKeys(platform: (typeof System)[keyof typeof System]) {
  const page = installPage({ platform })
  const host = () => page().host.host

  beforeEach(async () => {
    await page().send([getKeyboard], draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    await clientGets(page(), () => host().handleWindowFocusChanged(page().host.engine.focusedId))
  })

  const event = (type: string, code: string, init: FakeEventInit) => {
    const key = code.startsWith('Key') ? code.slice('Key'.length).toLowerCase() : code
    return new FakeEvent(type, { key, code, ...init }) as unknown as KeyboardEvent
  }
  const press = (code: string, init: FakeEventInit = {}) =>
    host().handleKeyDown(event('keydown', code, init))
  const release = (code: string, init: FakeEventInit = {}) =>
    host().handleKeyUp(event('keyup', code, init))
  /** What the client gets. A paste key goes to it once the browser has pasted. */
  const gets = (act: () => void) =>
    clientGets(page(), () => {
      act()
      return page().host.flush()
    })
  return { host, press, release, gets }
}

/**
 * While Command is down, a Mac tells of no release but that of the modifier keys. An app repeats a
 * key until it is let go, so it would go on after the finger has left the key.
 */
describe('keys with Command on a Mac', () => {
  const { host, press, release, gets } = installKeys(System.Mac)
  const REPEAT = { ...COMMAND, repeat: true }

  const SHORTCUTS = ['KeyV', 'KeyC', 'KeyA', 'KeyZ', 'ArrowLeft']
  test.each(
    ['MetaLeft', 'MetaRight'].flatMap((command) => SHORTCUTS.map((code) => ({ command, code }))),
  )('$command and $code: the key ends at once, and works alone later', async (keys) => {
    const { command, code } = keys
    await gets(() => press(command, COMMAND))
    expect(await gets(() => press(code, COMMAND))).toEqual(once(code))
    expect(await gets(() => release(command))).toEqual([up(command), modifiers(0)])
    expect(await gets(() => press(code))).toEqual([modifiers(0), down(code)])
    expect(await gets(() => release(code))).toEqual([up(code), modifiers(0)])
  })

  test.each(SHORTCUTS)('%s repeats as often as the browser says so', async (code) => {
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press(code, COMMAND))
    expect(await gets(() => press(code, REPEAT))).toEqual(once(code))
    expect(await gets(() => press(code, REPEAT))).toEqual(once(code))
    // Some systems do tell of the release.
    expect(await gets(() => release(code, COMMAND))).toEqual([])
    expect(await gets(() => press(code, COMMAND))).toEqual(once(code))
  })

  test('Shift stays down, since a Mac tells of its release', async () => {
    const both = { ...COMMAND, shiftKey: true }
    const again = once('KeyZ', COMMAND_MASK | SHIFT_MASK)
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press('ShiftLeft', both))
    expect(await gets(() => press('KeyZ', both))).toEqual(again)
    expect(await gets(() => press('KeyZ', { ...both, repeat: true }))).toEqual(again)
    expect(await gets(() => release('MetaLeft', { shiftKey: true }))).toEqual([
      up('MetaLeft'),
      modifiers(SHIFT_MASK),
    ])
    expect(await gets(() => release('ShiftLeft'))).toEqual([up('ShiftLeft'), modifiers(0)])
  })

  test('Command ends a key that was held before it', async () => {
    await gets(() => press('KeyZ'))
    expect(await gets(() => press('MetaLeft', COMMAND))).toEqual([
      up('KeyZ'),
      modifiers(COMMAND_MASK),
      down('MetaLeft'),
    ])
    expect(await gets(() => press('KeyZ', REPEAT))).toEqual([])
  })

  test('so does the release of a Command whose press went elsewhere', async () => {
    await gets(() => press('KeyZ'))
    expect(await gets(() => release('MetaLeft'))).toEqual([up('KeyZ'), modifiers(0)])
  })

  test('a Command from before the focus counts too', async () => {
    expect(await gets(() => press('KeyC', COMMAND))).toEqual(once('KeyC'))
    expect(await gets(() => release('MetaLeft'))).toEqual([modifiers(0)])
  })

  test('one of two Command keys is enough', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press('MetaRight', COMMAND))
    await gets(() => press('KeyZ', COMMAND))
    expect(await gets(() => release('MetaLeft', COMMAND))).toEqual([
      up('MetaLeft'),
      modifiers(COMMAND_MASK),
    ])
    expect(await gets(() => press('KeyZ', REPEAT))).toEqual(once('KeyZ'))
    expect(await gets(() => release('MetaRight'))).toEqual([up('MetaRight'), modifiers(0)])
  })

  test('a key that is still down after Command types nothing until pressed again', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press('KeyV', COMMAND))
    await gets(() => release('MetaLeft'))
    expect(await gets(() => press('KeyV', { repeat: true }))).toEqual([])
    expect(await gets(() => release('KeyV'))).toEqual([])
    expect(await gets(() => press('KeyV'))).toEqual([modifiers(0), down('KeyV')])
  })

  test('a key does not repeat where it was not pressed', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    expect(await gets(() => press('KeyW', REPEAT))).toEqual([])
    await gets(() => press('KeyZ', COMMAND))
    expect(await gets(() => press('KeyW', REPEAT))).toEqual([])
    await gets(() => host().handleBlur())
    expect(await gets(() => press('KeyZ', REPEAT))).toEqual([])
  })

  test('a paste key that still waits is sent before what follows, or not at all', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    const pasteAnd = (then: () => void) => () => {
      press('KeyV', COMMAND)
      then()
    }
    expect(await gets(pasteAnd(() => press('KeyV', REPEAT)))).toEqual([
      ...once('KeyV'),
      ...once('KeyV'),
    ])
    expect(await gets(pasteAnd(() => host().handleBlur()))).toEqual([up('MetaLeft'), modifiers(0)])
    await gets(() => press('MetaLeft', COMMAND))
    expect(await gets(pasteAnd(() => release('MetaLeft')))).toEqual([
      ...once('KeyV'),
      up('MetaLeft'),
      modifiers(0),
    ])
  })
})

describe('the same key away from a Mac', () => {
  const { press, release, gets } = installKeys(System.Linux)

  test('ends with its own release alone', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    expect(await gets(() => press('KeyA', COMMAND))).toEqual([
      modifiers(COMMAND_MASK),
      down('KeyA'),
    ])
    expect(await gets(() => press('KeyA', { ...COMMAND, repeat: true }))).toEqual([])
    expect(await gets(() => release('MetaLeft'))).toEqual([up('MetaLeft'), modifiers(0)])
    expect(await gets(() => release('KeyA'))).toEqual([up('KeyA'), modifiers(0)])
  })
})
