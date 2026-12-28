import { expect, test } from 'bun:test'
import { commandList, type Command } from '../../../src/desktop/commands/list'
import { bindNavigation, retainChoice } from '../../../src/desktop/commands/navigation'
import { bindDesktopKeys } from '../../../src/desktop/keys'
import { FakeEvent, type FakeEventInit } from '../wm/fake-dom'
import { createViews } from '../wm/harness'

test('a choice follows its command through insertions and stays lost until a query edit', () => {
  const items = commandList({ target: 'first', execute() {} })
  const query = 'window'
  const item = items[0]!
  const inserted = { ...item }
  const updated = [inserted].concat(items)
  expect(retainChoice(undefined, query, updated)).toBeUndefined()
  const moved = retainChoice({ query, item, index: 0 }, query, updated)
  expect(moved?.item).toBe(item)
  expect(moved?.index).toBe(1)
  const missing = retainChoice(moved, query, [inserted])
  expect(missing).toEqual({ query, item: undefined, index: -1 })
  expect(retainChoice(missing, query, updated)).toBe(missing)
  expect(retainChoice(missing, query + ' ', updated)).toBeUndefined()
})

test('the search field alone owns wraparound and picking for its mounted lifetime', () => {
  const { views, doc, root, abort } = createViews()
  const keys = views.keys(doc as unknown as Document)!
  const input = doc.createElement('input')
  const close = doc.createElement('button')
  root.append(input, close)
  let items = commandList({ target: null, execute() {}, lock() {} })
  let active = 0
  const picked: Command[] = []
  const release = bindNavigation(keys, input as unknown as HTMLInputElement, {
    items: () => items,
    active: () => active,
    select: (index) => {
      active = index
    },
    pick: (item) => picked.push(item),
  })
  function press(key: string, init: FakeEventInit = {}) {
    const event = new FakeEvent('keydown', { key, code: key, ...init })
    doc.activeElement!.dispatchEvent(event)
    doc.activeElement!.dispatchEvent(new FakeEvent('keyup', { key, code: key, ...init }))
    return event.defaultPrevented
  }
  try {
    input.focus()
    expect(press('ArrowUp')).toBe(true)
    expect(active).toBe(items.length - 1)
    expect(press('ArrowDown')).toBe(true)
    expect(active).toBe(0)
    expect(press('Enter', { isComposing: true })).toBe(false)
    expect(press('Enter')).toBe(true)
    expect(picked).toEqual([items[0]!])
    active = -1
    expect(press('Enter')).toBe(true)
    expect(picked).toHaveLength(1)
    press('ArrowUp')
    expect(active).toBe(items.length - 1)
    active = -1
    press('ArrowDown')
    expect(active).toBe(0)
    close.focus()
    expect(press('Enter')).toBe(false)
    expect(press('ArrowDown')).toBe(false)
    input.focus()
    items = []
    press('ArrowUp')
    press('Enter')
    expect(active).toBe(0)
    expect(picked).toHaveLength(1)
    release()
    expect(press('ArrowUp')).toBe(false)
    expect(press('Enter')).toBe(false)
  } finally {
    abort.abort()
  }
})

const apple = { key: 'p', code: 'KeyP', metaKey: true }
const other = { key: 'K', code: 'KeyK', altKey: true, shiftKey: true }

for (const platform of ['mac', 'linux', 'windows'] as const) {
  test(`${platform} uses one palette chord at the desktop and in search, leaving Ctrl+P alone`, () => {
    const { views, doc, root, abort } = createViews({ platform })
    const document = doc as unknown as Document
    const input = doc.createElement('input')
    root.append(input)
    const toggle = platform === 'mac' ? apple : other
    let toggles = 0
    const actions = { commands: () => toggles++, step() {}, workspaces() {} }
    const keys = bindDesktopKeys(
      document.body,
      views.keys(document)!,
      platform,
      actions,
      abort.signal,
    )
    const press = (stroke: FakeEventInit) => {
      const event = new FakeEvent('keydown', stroke)
      input.dispatchEvent(event)
      input.dispatchEvent(new FakeEvent('keyup', stroke))
      return event.defaultPrevented
    }
    try {
      input.focus()
      expect(press(toggle)).toBe(true)
      expect(toggles).toBe(1)
      const release = bindNavigation(keys, input as unknown as HTMLInputElement, {
        items: () => [],
        active: () => 0,
        select() {},
        pick() {},
      })
      expect(press({ key: 'p', code: 'KeyP', ctrlKey: true })).toBe(false)
      expect(press(platform === 'mac' ? other : apple)).toBe(false)
      expect(press({ ...toggle, repeat: true })).toBe(true)
      expect(toggles).toBe(1)
      expect(press(toggle)).toBe(true)
      expect(toggles).toBe(2)
      release()
      expect(press({ key: 'p', code: 'KeyP', ctrlKey: true })).toBe(false)
      expect(press(toggle)).toBe(true)
      expect(toggles).toBe(3)
    } finally {
      abort.abort()
    }
  })
}
