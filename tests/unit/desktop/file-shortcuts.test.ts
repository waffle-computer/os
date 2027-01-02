import { expect, test } from 'bun:test'
import { bindDesktopKeys } from '../../../src/desktop/keys'
import { FakeEvent, type FakeEventInit } from '../wm/fake-dom'
import { createViews } from '../wm/harness'

function desktop() {
  const h = createViews({ platform: 'linux' })
  const doc = h.doc as unknown as Document
  const keys = h.views.keys(doc)!
  const log: string[] = []
  const actions = {
    commands: () => log.push('commands'),
    step: (delta: number) => log.push(String(delta)),
    workspaces: () => log.push('workspaces'),
  }
  const { bindFileItem: attach } = bindDesktopKeys(
    doc.body,
    keys,
    h.views.keymap.platform,
    actions,
    h.presentation.signal,
  )
  function item(name: string, writable = true) {
    const window = h.doc.createElement('div')
    const button = h.doc.createElement('button')
    h.root.append(window)
    window.append(button)
    function record(action: string) {
      if (writable) log.push(action + ' ' + name)
      return writable
    }
    const release = attach(button as unknown as HTMLButtonElement, {
      rename: () => record('rename'),
      remove: () => record('remove'),
    })
    return { button, release }
  }
  function press(key: string, options: FakeEventInit = {}) {
    const target = h.doc.activeElement!
    const down = new FakeEvent('keydown', { key, code: key, ...options })
    const up = new FakeEvent('keyup', { key, code: key, ...options })
    target.dispatchEvent(down)
    target.dispatchEvent(up)
    expect(up.defaultPrevented).toBe(down.defaultPrevented)
    return down.defaultPrevented
  }
  return { h, log, item, press }
}

test('file actions stay with the focused window and expire with each button and presentation', () => {
  const { h, log, item, press } = desktop()
  try {
    const first = item('first')
    const second = item('second')
    first.button.focus()
    expect(press('F2')).toBe(true)
    second.button.focus()
    expect(press('Delete')).toBe(true)
    second.release()
    expect(press('Delete')).toBe(false)
    first.button.focus()
    expect(press('Delete')).toBe(true)
    h.presentation.abort()
    expect(press('F2')).toBe(false)
    expect(log).toEqual(['rename first', 'remove second', 'remove first'])
  } finally {
    h.abort.abort()
  }
})

test('file buttons keep desktop and window shortcuts without claiming text editing or unavailable actions', () => {
  const { h, log, item, press } = desktop()
  try {
    for (const control of ['input', 'textarea', 'button']) {
      const field = h.doc.createElement(control)
      h.root.append(field)
      field.focus()
      expect(press('Delete')).toBe(false)
      expect(press('F2')).toBe(false)
    }
    item('read only', false).button.focus()
    expect(press('F2')).toBe(false)
    expect(press('Delete')).toBe(false)
    item('notes').button.focus()
    expect(press('Delete', { shiftKey: true })).toBe(false)
    expect(press('Delete', { isComposing: true })).toBe(false)
    expect(press('F2', { repeat: true })).toBe(false)
    expect(press('K', { code: 'KeyK', altKey: true, shiftKey: true })).toBe(true)
    expect(press('ArrowLeft', { ctrlKey: true, altKey: true })).toBe(true)
    expect(press('Enter', { altKey: true, shiftKey: true })).toBe(true)
    expect(h.newTerminals).toBe(1)
    expect(log).toEqual(['commands', '-1'])
  } finally {
    h.abort.abort()
  }
})
