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

describe('keys that a Mac does not tell the release of while Command is down', () => {
  const { host, press, release, gets } = installKeys(System.Mac)

  const SHORTCUTS = ['KeyV', 'KeyC', 'KeyA', 'KeyZ', 'ArrowLeft']
  test.each(
    ['MetaLeft', 'MetaRight'].flatMap((command) => SHORTCUTS.map((code) => ({ command, code }))),
  )('$command ends $code, which then works alone', async ({ command, code }) => {
    await gets(() => press(command, COMMAND))
    expect(await gets(() => press(code, COMMAND))).toEqual([modifiers(COMMAND_MASK), down(code)])
    expect(await gets(() => release(command))).toEqual([up(code), up(command), modifiers(0)])
    expect(await gets(() => press(code))).toEqual([modifiers(0), down(code)])
    expect(await gets(() => release(code))).toEqual([up(code), modifiers(0)])
  })

  test('Command ends all of them, and none that was let go before', async () => {
    await gets(() => press('KeyB'))
    await gets(() => release('KeyB'))
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press('KeyC', COMMAND))
    await gets(() => press('KeyV', COMMAND))
    expect(await gets(() => release('MetaLeft'))).toEqual([
      up('KeyC'),
      up('KeyV'),
      up('MetaLeft'),
      modifiers(0),
    ])
  })

  test('the last of two Command keys ends them', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press('MetaRight', COMMAND))
    await gets(() => press('KeyZ', COMMAND))
    expect(await gets(() => release('MetaLeft', COMMAND))).toEqual([
      up('MetaLeft'),
      modifiers(COMMAND_MASK),
    ])
    expect(await gets(() => release('MetaRight'))).toEqual([
      up('KeyZ'),
      up('MetaRight'),
      modifiers(0),
    ])
  })

  test('a Command from before the focus ends them too', async () => {
    await gets(() => press('KeyC', COMMAND))
    expect(await gets(() => release('MetaLeft'))).toEqual([up('KeyC'), modifiers(0)])
  })

  test('a key that is still down types nothing until it is pressed again', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press('KeyV', COMMAND))
    await gets(() => release('MetaLeft'))
    expect(await gets(() => press('KeyV', { repeat: true }))).toEqual([])
    expect(await gets(() => release('KeyV'))).toEqual([])
    expect(await gets(() => press('KeyV'))).toEqual([modifiers(0), down('KeyV')])
  })

  test('Shift stays down, since a Mac tells of its release', async () => {
    const both = { ...COMMAND, shiftKey: true }
    await gets(() => press('ShiftLeft', { shiftKey: true }))
    await gets(() => press('MetaLeft', both))
    await gets(() => press('KeyZ', both))
    expect(await gets(() => release('MetaLeft', { shiftKey: true }))).toEqual([
      up('KeyZ'),
      up('MetaLeft'),
      modifiers(SHIFT_MASK),
    ])
    expect(await gets(() => release('ShiftLeft'))).toEqual([up('ShiftLeft'), modifiers(0)])
  })

  test.each(['KeyV', 'KeyZ'])('%s counts each time while Command stays down', async (code) => {
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press(code, COMMAND))
    expect(await gets(() => press(code, { ...COMMAND, repeat: true }))).toEqual([])
    expect(await gets(() => press(code, COMMAND))).toEqual([
      up(code),
      modifiers(COMMAND_MASK),
      down(code),
    ])
  })

  test('a paste key that still waits is sent before it ends, or not at all', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    const pasteAnd = (end: () => void) => () => {
      press('KeyV', COMMAND)
      end()
    }
    expect(await gets(pasteAnd(() => host().handleBlur()))).toEqual([up('MetaLeft'), modifiers(0)])
    await gets(() => press('MetaLeft', COMMAND))
    expect(await gets(pasteAnd(() => release('MetaLeft')))).toEqual([
      modifiers(COMMAND_MASK),
      down('KeyV'),
      up('KeyV'),
      up('MetaLeft'),
      modifiers(0),
    ])
  })
})

describe('the same key away from a Mac', () => {
  const { press, release, gets } = installKeys(System.Linux)

  test('ends with its own release alone', async () => {
    await gets(() => press('MetaLeft', COMMAND))
    await gets(() => press('KeyA', COMMAND))
    expect(await gets(() => release('MetaLeft'))).toEqual([up('MetaLeft'), modifiers(0)])
    expect(await gets(() => release('KeyA'))).toEqual([up('KeyA'), modifiers(0)])
  })
})
