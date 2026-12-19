import { expect, test } from 'bun:test'
import type { Terminal, TerminalDataEvent, TerminalKeyInput } from 'ghostty-webgpu'
import { TerminalSession } from 'ghostty-webgpu/core'
import { connectInput, routeInput } from '../../src/terminal/input'
import type { TypedInput } from '../../src/terminal/key-input'
import { EarlyField } from '../../src/ui/early-field'
import { EarlyInput } from '../../src/ui/early-input'
import { FakeDocument, FakeEvent } from './wm/fake-dom'

const bytes = (text: string) => new TextEncoder().encode(text)

function setup(attached: boolean) {
  const calls: string[] = []
  const record = (kind: string) => (sent: Uint8Array) => {
    calls.push(`${kind} ${new TextDecoder().decode(sent)}`)
    return Promise.resolve()
  }
  const port = {
    attached: () => attached,
    writeInput: record('input'),
    writeReply: record('reply'),
    report: () => calls.push('error'),
  }
  return { calls, route: routeInput(port), port }
}

test("the terminal's answers take their own way to the program", () => {
  const { calls, route } = setup(true)
  route({ bytes: bytes('ls'), origin: 'input' })
  route({ bytes: bytes('\x1b[1;1R'), origin: 'reply' })
  expect(calls).toEqual(['input ls', 'reply \x1b[1;1R'])
})

test('with no shell attached nothing is written', () => {
  const { calls, route } = setup(false)
  route({ bytes: bytes('ls'), origin: 'input' })
  route({ bytes: bytes('\x1b[1;1R'), origin: 'reply' })
  expect(calls).toEqual([])
})

/** Exercise Ghostty's synchronous encoder and parser with only the canvas host replaced. */
function host(session: TerminalSession, doc: FakeDocument) {
  const textarea = doc.createElement('textarea')
  return {
    textarea,
    focus: () => textarea.focus(),
    connectInput: () => ({ dispose() {} }),
    onData: (listener: (data: TerminalDataEvent) => void) => session.on('data', listener),
    key: (key: TerminalKeyInput) => session.key(key),
    sendGeneratedInput(input: TypedInput) {
      if (input.type === 'key') return session.key(input.input)
      if (input.type === 'paste') return session.paste(input.data)
      return session.sendInput(input.type === 'composition' ? input.text : input.data)
    },
  }
}

test('detach keeps queued typing and parser replies, retires Ctrl and admits one fresh key', async () => {
  const { port, calls } = setup(true)
  const doc = new FakeDocument()
  const session = await TerminalSession.create()
  const terminal = host(session, doc)
  const control: boolean[] = []
  let enabled = true
  const view = connectInput(terminal as unknown as Terminal, {
    ...port,
    controlChanged: (value) => control.push(value),
    inputEnabled: () => enabled,
  })
  try {
    view.focus()
    expect(doc.activeElement).toBe(terminal.textarea)
    view.keys.toggleControl()
    enabled = false
    view.setInputEnabled(false)
    expect(doc.activeElement).toBeNull()
    view.keys.toggleControl()
    view.keys.press('Enter')
    session.sendInput('unowned')
    view.type({ type: 'text', data: 'owed' })
    session.write('output\x1b[6n')
    expect(calls).toEqual(['input owed', 'reply \x1b[1;7R'])
    expect(control).toEqual([true, false])
    view.setInputEnabled(true)
    view.focus()
    expect(doc.activeElement).toBeNull()
    enabled = true
    view.keys.press('Enter')
    expect(calls).toEqual(['input owed', 'reply \x1b[1;7R', 'input \r'])
  } finally {
    view.dispose()
    session.dispose()
  }
  expect(terminal.textarea.listenerCount('keydown')).toBe(0)
})

test('retire a pre-console press, paste and composition without losing accepted keys', () => {
  const doc = new FakeDocument()
  const mount = doc.createElement('div')
  let enabled = true
  const field = new EarlyField(mount as unknown as HTMLElement, new EarlyInput(), () => enabled)
  field.focus()
  const target = doc.activeElement!
  const enter = { code: 'Enter', key: 'Enter' }
  target.dispatchEvent(new FakeEvent('keydown', enter))
  target.dispatchEvent(new FakeEvent('keydown', { code: 'KeyV', key: 'v', ctrlKey: true }))
  target.dispatchEvent(new FakeEvent('compositionstart'))
  Object.assign(target, { value: 'not committed' })
  enabled = false
  field.retireInput()
  field.focus()
  expect(doc.activeElement).toBeNull()
  field.keys.press('Tab')
  enabled = true
  expect(target.dispatchEvent(new FakeEvent('paste'))).toBe(false)
  target.dispatchEvent(new FakeEvent('keydown', { ...enter, repeat: true }))
  target.dispatchEvent(new FakeEvent('compositionend'))
  Object.assign(target, { value: 'late edit' })
  target.dispatchEvent(new FakeEvent('input', { isComposing: true }))
  target.dispatchEvent(new FakeEvent('compositionstart'))
  Object.assign(target, { value: 'new' })
  target.dispatchEvent(new FakeEvent('compositionend'))
  const outside = doc.createElement('button')
  outside.focus()
  const inputs: TypedInput[] = []
  field.handTo({ focus: () => mount.focus(), type: (input) => inputs.push(input) })
  expect(doc.activeElement).toBe(outside)
  expect(inputs).toMatchObject([
    { type: 'key', input: { code: 'Enter' } },
    { type: 'text', data: 'new' },
  ])
})
