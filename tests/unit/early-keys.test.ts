import { afterAll, beforeAll, expect, test } from 'bun:test'
import { EarlyKeys } from '../../src/ui/early-keys'
import { FakeDocument, FakeEvent, type FakeEventInit } from './wm/fake-dom'

interface ReplayedInit extends FakeEventInit {
  readonly data?: string
  readonly inputType?: string
}

/** Stands in for the DOM constructors `EarlyKeys` replays with. */
class ReplayedEvent extends FakeEvent {
  readonly data: string | undefined
  readonly inputType: string | undefined

  constructor(type: string, init: ReplayedInit = {}) {
    super(type, init)
    this.data = init.data
    this.inputType = init.inputType
  }
}

const DOM_EVENTS = ['KeyboardEvent', 'InputEvent'] as const
beforeAll(() => {
  for (const name of DOM_EVENTS) Reflect.set(globalThis, name, ReplayedEvent)
})
afterAll(() => {
  for (const name of DOM_EVENTS) Reflect.deleteProperty(globalThis, name)
})

function setup() {
  const doc = new FakeDocument()
  const mount = doc.createElement('div')
  const input = doc.createElement('textarea')
  mount.append(input)
  doc.body.append(mount)
  const received: string[] = []
  const note = (event: FakeEvent) => {
    const { data, inputType } = event as ReplayedEvent
    const what = data === undefined ? event.key : `${inputType}:${data}`
    received.push(`${event.type} ${event.ctrlKey ? 'Ctrl+' : ''}${what}`)
  }
  for (const type of ['keydown', 'keyup', 'input']) input.addEventListener(type, note)
  const dispatch = <T extends FakeEvent>(event: T) => {
    doc.activeElement!.dispatchEvent(event)
    return event
  }
  const press = (init: FakeEventInit) => {
    const event = dispatch(new FakeEvent('keydown', init))
    dispatch(new FakeEvent('keyup', init))
    return event
  }
  const send = (type: string, fields: object) =>
    dispatch(Object.assign(new FakeEvent(type), fields))
  const paste = (text: string) => send('paste', { clipboardData: { getData: () => text } })
  const keys = new EarlyKeys(doc.body as unknown as HTMLElement)
  const replay = () => keys.replay(mount as unknown as Element)
  return { doc, input, received, press, send, paste, keys, replay }
}

test('keys and pastes made before a terminal has a view replay into it in order', () => {
  const { doc, input, received, press, paste, keys, replay } = setup()
  keys.catch()
  // The field only passes keys on: no focus moves, and nothing is left in it.
  expect(press({ key: 'l' }).defaultPrevented).toBe(true)
  expect(press({ key: 'Tab' }).defaultPrevented).toBe(true)
  expect(paste('s -l').defaultPrevented).toBe(true)
  keys.catch()
  press({ key: 'Enter' })
  expect(received).toEqual([])

  input.focus()
  replay()
  const replayed = [
    'keydown l',
    'keyup l',
    'keydown Tab',
    'keyup Tab',
    'input insertFromPaste:s -l',
    'keydown Enter',
    'keyup Enter',
  ]
  expect(received).toEqual(replayed)
  expect(doc.body.children).toHaveLength(1)

  replay()
  expect(received).toEqual(replayed)
})

test('text that no key press carried is kept once', () => {
  const { received, send, keys, replay } = setup()
  keys.catch()
  send('input', { data: 'wo', inputType: 'insertCompositionText' })
  send('compositionend', { data: 'word' })
  send('input', { data: 'word', inputType: 'insertCompositionText' })
  send('compositionend', { data: '' })
  send('input', { data: '!', inputType: 'insertText' })
  replay()
  expect(received).toEqual(['input insertText:word', 'input insertText:!'])
})

test('browser shortcuts stay with the browser, and Ctrl+C is kept for the shell', () => {
  const { received, press, keys, replay } = setup()
  keys.catch()
  const shortcuts: FakeEventInit[] = [
    { key: 'r', ctrlKey: true },
    { key: 'd', ctrlKey: true },
    { key: 'r', metaKey: true },
    { key: 'c', metaKey: true },
    { key: 'F5' },
    { key: 'Shift' },
    { key: 'Unidentified' },
    { key: 'a', isComposing: true },
  ]
  for (const init of shortcuts) expect(press(init).defaultPrevented).toBe(false)
  expect(press({ key: 'c', ctrlKey: true }).defaultPrevented).toBe(true)
  replay()
  expect(received).toEqual(['keydown Ctrl+c', 'keyup Ctrl+c'])
})

test('an element that has focus keeps it and its keys', () => {
  const { doc, received, press, keys, replay } = setup()
  const button = doc.createElement('button')
  doc.body.append(button)
  button.focus()
  keys.catch()
  expect(doc.activeElement).toBe(button)
  expect(press({ key: 'Enter' }).defaultPrevented).toBe(false)
  replay()
  expect(received).toEqual([])
})

test('when no terminal opens, the field goes and takes what it caught', () => {
  const { doc, received, press, keys, replay } = setup()
  keys.catch()
  press({ key: 'a' })
  keys.drop()
  expect(doc.body.children).toHaveLength(1)
  replay()
  expect(received).toEqual([])
})
