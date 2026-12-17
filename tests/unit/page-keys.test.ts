import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PageKeys } from '../../src/ui/page-keys'
import { FakeDocument, FakeEvent, type FakeEventInit } from './wm/fake-dom'

interface ReplayedInit extends FakeEventInit {
  readonly data?: string
  readonly inputType?: string
}

/** Stands in for the DOM constructors `PageKeys` replays with. */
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
  const input = doc.createElement('textarea')
  doc.body.append(input)
  const received: string[] = []
  const note = (event: FakeEvent) => {
    const { data, inputType } = event as ReplayedEvent
    const what = data === undefined ? event.key : `${inputType}:${data}`
    received.push(`${event.type} ${event.ctrlKey ? 'Ctrl+' : ''}${what}`)
  }
  for (const type of ['keydown', 'keyup', 'input']) input.addEventListener(type, note)
  const press = (init: FakeEventInit, target = doc.body) => {
    const event = new FakeEvent('keydown', init)
    target.dispatchEvent(event)
    target.dispatchEvent(new FakeEvent('keyup', init))
    return event
  }
  const paste = (text: string) => {
    const event = Object.assign(new FakeEvent('paste'), {
      clipboardData: { getData: () => text },
    })
    doc.body.dispatchEvent(event)
    return event
  }
  const keys = new PageKeys(doc as unknown as Document)
  return { doc, input, received, press, paste, keys }
}

test('keys and pastes made before a terminal has focus replay into it in order', () => {
  const { input, received, press, paste, keys } = setup()
  keys.record()
  // Recorded keys do nothing in the page: no scrolling, focus moves or quick find.
  expect(press({ key: 'l' }).defaultPrevented).toBe(true)
  expect(press({ key: 'Tab' }).defaultPrevented).toBe(true)
  expect(paste('s -l').defaultPrevented).toBe(true)
  keys.record()
  press({ key: 'Enter' })
  expect(received).toEqual([])

  input.focus()
  keys.replay()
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

  // The terminal has the keyboard now: nothing is recorded or replayed again.
  expect(press({ key: 'x' }).defaultPrevented).toBe(false)
  keys.replay()
  expect(received).toEqual(replayed)
})

test('browser shortcuts stay with the browser, and Ctrl+C is kept for the shell', () => {
  const { input, received, press, keys } = setup()
  keys.record()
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
  input.focus()
  keys.replay()
  expect(received).toEqual(['keydown Ctrl+c', 'keyup Ctrl+c'])
})

test('a key for a focused element, or one already handled, is not recorded', () => {
  const { doc, input, received, press, keys } = setup()
  const button = doc.createElement('button')
  doc.body.append(button)
  keys.record()
  expect(press({ key: 'Enter' }, button).defaultPrevented).toBe(false)
  const handled = new FakeEvent('keydown', { key: 'Enter' })
  handled.preventDefault()
  doc.body.dispatchEvent(handled)
  input.focus()
  keys.replay()
  expect(received).toEqual([])
})

test('dropping forgets what was recorded and gives the page its keys back', () => {
  const { input, received, press, keys } = setup()
  keys.record()
  press({ key: 'a' })
  keys.drop()
  expect(press({ key: 'Enter' }).defaultPrevented).toBe(false)
  input.focus()
  keys.replay()
  expect(received).toEqual([])
})
