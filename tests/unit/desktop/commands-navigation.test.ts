import { expect, test } from 'bun:test'
import { commandList, type Command } from '../../../src/desktop/commands/list'
import { bindNavigation } from '../../../src/desktop/commands/navigation'
import { FakeEvent, type FakeEventInit } from '../wm/fake-dom'
import { createViews } from '../wm/harness'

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
