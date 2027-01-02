import { expect, spyOn, test } from 'bun:test'
import type {
  Terminal,
  TerminalDataEvent,
  TerminalInputHandler,
  TerminalKeyInput,
} from 'ghostty-webgpu'
import { TerminalSession } from 'ghostty-webgpu/core'
import { createDomInputController } from '../../node_modules/ghostty-webgpu/dist/dom/input.js'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { stroke } from '../../src/terminal/keys'
import { consolePage } from './fixtures/console-page'
import { parserOutput } from './fixtures/terminal-display'
import { setFakeTerminalOpener } from './fixtures/desktop'
import { changed, follower } from './fixtures/terminal-view'
import { connectInput, routeInput } from '../../src/terminal/input'
import type { TypedInput } from '../../src/terminal/key-input'
import { EarlyField } from '../../src/ui/early-field'
import { EarlyInput } from '../../src/ui/early-input'
import { TouchKeys, type KeyTarget, type TouchKeysBuilder } from '../../src/ui/accessory'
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
    canReply: () => attached,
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
    element: doc.createElement('div'),
    selectionCoordinates: () => session.selectionCoordinates(),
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

async function consoleInput(inputEnabled = () => true) {
  const { port, calls } = setup(true)
  const doc = new FakeDocument()
  const session = await TerminalSession.create()
  const terminal = host(session, doc)
  const control: boolean[] = []
  const view = connectInput(terminal as unknown as Terminal, {
    ...port,
    controlChanged: (value) => control.push(value),
    inputEnabled,
  })
  const borrow = () =>
    new EarlyField(
      terminal.element as unknown as HTMLElement,
      new EarlyInput(),
      undefined,
      undefined,
      view,
    )
  return { view, session, terminal, doc, calls, control, borrow }
}

test('only an active terminal with selected cells claims a context menu', async () => {
  const { view, session, terminal } = await consoleInput()
  const menu = () => terminal.element.dispatchEvent(new FakeEvent('contextmenu'))
  try {
    expect(menu()).toBe(true)
    session.selectRange({ x: 0, y: 0 }, { x: 4, y: 0 })
    expect(menu()).toBe(false)
    view.covered()
    expect(menu()).toBe(true)
    const next = new FakeDocument()
    terminal.element = next.createElement('div')
    terminal.textarea = next.createElement('textarea')
    view.reveal()
    expect(menu()).toBe(false)
    session.clearSelection()
    expect(menu()).toBe(true)
  } finally {
    view.dispose()
    session.dispose()
  }
  expect(terminal.element.listenerCount('contextmenu')).toBe(0)
})

test('detach keeps queued typing and parser replies, retires Ctrl and admits one fresh key', async () => {
  let enabled = true
  const { view, session, terminal, doc, calls, control } = await consoleInput(() => enabled)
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

test('printable touch keys carry the layout character to Ghostty before and after opening', async () => {
  const { port, calls } = setup(true)
  const doc = new FakeDocument()
  const mount = doc.createElement('div') as unknown as HTMLElement
  const field = new EarlyField(mount, new EarlyInput())
  const session = await TerminalSession.create()
  const terminal = host(session, doc)
  const view = connectInput(terminal as unknown as Terminal, { ...port, controlChanged() {} })
  try {
    field.keys.press('Slash', false, '/')
    field.keys.press('KeyQ', false, 'a')
    field.handTo(view)
    view.keys.press('Slash', false, '/')
    view.keys.press('KeyQ', false, 'a')
    expect(calls).toEqual(['input /', 'input a', 'input /', 'input a'])
  } finally {
    view.dispose()
    session.dispose()
  }
})

function chordButtons(buttons: HTMLButtonElement[]): TouchKeysBuilder {
  return ({ slot, bind }) => {
    const add = (code: string, control = false, text?: string) => {
      const button = slot.ownerDocument.createElement('button')
      slot.append(button)
      bind.key(button, code, { control, text })
      buttons.push(button)
    }
    add('KeyX', false, 'x')
    add('KeyC', true, '.')
    add('KeyI', true)
    add('KeyM', true)
    add('NumpadEnter')
    add('F25')
    return { dispose() {} }
  }
}

test('custom chords preserve startup typing unless the guest gets a genuine interrupt', async () => {
  const { port, calls } = setup(true)
  const doc = new FakeDocument()
  const main = doc.createElement('main')
  const row = doc.createElement('div')
  doc.body.append(main)
  main.append(row)
  const mount = doc.createElement('div') as unknown as HTMLElement
  const field = new EarlyField(mount, new EarlyInput())
  const owner = new AbortController()
  let target: KeyTarget = field
  const keys = new TouchKeys(
    row as unknown as HTMLElement,
    main as unknown as HTMLElement,
    () => target,
    owner.signal,
    (error) => {
      throw error
    },
  )
  const session = await TerminalSession.create()
  const view = connectInput(host(session, doc) as unknown as Terminal, {
    ...port,
    controlChanged() {},
  })
  const buttons: HTMLButtonElement[] = []
  try {
    keys.mount(chordButtons(buttons))
    keys.render({ available: true, held: false, suspended: false })
    field.keys.press('KeyB', false, 'b')
    field.keys.press('KeyC', true, 'с')
    field.keys.press('KeyY', false, 'y')
    field.keys.press('KeyI', true, 'c')
    for (const button of buttons) button.click()
    field.handTo(view)
    const sent = [
      'input x',
      'input \x1b[46;5u',
      'input \x1b[105;5u',
      'input \x1b[109;5u',
      'input \r',
      'input \x1b[46~',
    ]
    expect(calls.splice(0)).toEqual(['input \x03'].concat(sent))
    target = { ...view, mount }
    for (const button of buttons) button.click()
    view.keys.press('KeyC', true, 'с')
    view.keys.press('KeyI', true, 'c')
    expect(calls).toEqual(sent.concat('input \x03', 'input \x03'))
  } finally {
    owner.abort()
    view.dispose()
    session.dispose()
  }
})

test('losing a document rejects new edits but keeps the outgoing claim until the switch', async () => {
  const { port, calls } = setup(true)
  const session = await TerminalSession.create()
  const terminal = host(session, new FakeDocument())
  const view = connectInput(terminal as unknown as Terminal, { ...port, controlChanged() {} })
  const old = terminal.textarea
  try {
    view.focus()
    view.retireRoute()
    view.setInputEnabled(false)
    expect(old.ownerDocument.activeElement).toBe(old)
    view.setInputEnabled(true)
    const press = new FakeEvent('keydown', { code: 'KeyA', key: 'a' })
    expect(old.dispatchEvent(press)).toBe(false)
    session.sendInput('settled')
    view.covered()
    expect(old.listenerCount('keydown')).toBe(0)
    const next = new FakeDocument().createElement('textarea')
    terminal.textarea = next
    session.sendInput('hidden')
    session.write('output\x1b[6n')
    expect(view.inputEnabled()).toBe(false)
    expect(calls).toEqual(['input settled', 'reply \x1b[1;7R'])
    view.reveal()
    expect(next.listenerCount('keydown')).toBe(1)
    expect(next.dispatchEvent(new FakeEvent('keydown', { code: 'KeyA', repeat: true }))).toBe(false)
    expect(next.dispatchEvent(new FakeEvent('compositionend'))).toBe(false)
    expect(next.dispatchEvent(new FakeEvent('compositionstart'))).toBe(true)
    expect(next.dispatchEvent(new FakeEvent('compositionend'))).toBe(true)
    session.sendInput('fresh')
    expect(calls).toEqual(['input settled', 'reply \x1b[1;7R', 'input fresh'])
  } finally {
    view.dispose()
    session.dispose()
  }
  expect(terminal.textarea.listenerCount('keydown')).toBe(0)
})

test('retiring the document leaves the focused early field in place and hands over accepted input', () => {
  const doc = new FakeDocument()
  const field = new EarlyField(doc.body as unknown as HTMLElement, new EarlyInput())
  field.focus()
  const target = doc.activeElement!
  const enter = { code: 'Enter', key: 'Enter' }
  target.dispatchEvent(new FakeEvent('keydown', enter))
  field.retireDocument()
  field.retireInput()
  target.dispatchEvent(new FakeEvent('keydown', enter))
  const typed: TypedInput[] = []
  field.handTo({ focus: () => doc.body.focus(), type: (input) => typed.push(input) })
  expect(typed).toMatchObject([{ type: 'key', input: { code: 'Enter' } }])
  expect(doc.activeElement).toBe(target)
  expect(target.isConnected).toBe(true)
  expect(target.listenerCount('keydown')).toBe(0)
})

test('a mirror accepts fresh typing and never answers the parser', async () => {
  const { port, calls } = setup(true)
  const session = await TerminalSession.create()
  const terminal = host(session, new FakeDocument())
  const view = connectInput(terminal as unknown as Terminal, {
    ...port,
    canReply: () => false,
    controlChanged() {},
  })
  try {
    session.write('prompt\x1b[6n')
    view.keys.press('Enter')
    view.setInputEnabled(false)
    session.write('\x1b[6n')
    expect(calls).toEqual(['input \r'])
  } finally {
    view.dispose()
    session.dispose()
  }
})

test('promotion disarms Ctrl while keeping an idle console focused', async () => {
  const { view, session, terminal, doc, calls, control } = await consoleInput()
  try {
    view.focus()
    view.keys.toggleControl()
    expect(view.keys.controlArmed).toBe(true)
    view.setInputEnabled(false, { keepIdleFocus: true })
    view.setInputEnabled(true)
    expect(doc.activeElement).toBe(terminal.textarea)
    expect(view.keys.controlArmed).toBe(false)
    expect(control).toEqual([true, false])
    expect(calls).toBeEmpty()
    view.keys.press('KeyC', false, 'c')
    expect(calls).toEqual(['input c'])
  } finally {
    view.dispose()
    session.dispose()
  }
})

test('borrowed Ctrl skips paste and IME, applies to touch and physical strokes, and retires with the client', async () => {
  const { view, session, terminal, calls, borrow } = await consoleInput()
  const field = borrow()
  try {
    const { textarea } = terminal
    field.keys.toggleControl()
    textarea.dispatchEvent(
      Object.assign(new FakeEvent('paste'), {
        clipboardData: { getData: () => 'c' },
      }),
    )
    textarea.dispatchEvent(new FakeEvent('compositionstart'))
    textarea.value = 'c'
    textarea.dispatchEvent(Object.assign(new FakeEvent('compositionend'), { data: 'c' }))
    expect(view.keys.controlArmed).toBe(true)
    field.keys.press('KeyD', false, 'd')
    expect(view.keys.controlArmed).toBe(false)
    field.keys.toggleControl()
    const press = new FakeEvent('keydown', { code: 'KeyB', key: 'b' })
    expect(textarea.dispatchEvent(press)).toBe(false)
    expect(view.keys.controlArmed).toBe(false)
    expect(calls).toBeEmpty()
    field.handTo(view)
    expect(calls).toEqual(['input c', 'input c', 'input \x04', 'input \x02'])
    view.setInputEnabled(false)
    view.setInputEnabled(true)
    field.keys.toggleControl()
    expect(view.keys.controlArmed).toBe(false)
  } finally {
    field.remove()
    view.dispose()
    session.dispose()
  }
})

/** Replace only the renderer. Both key presses and queued edits pass through Ghostty's VT. */
function useParser(parser: TerminalSession) {
  setFakeTerminalOpener(async (mount, port) => {
    let claim!: TerminalInputHandler
    const terminal = {
      ...host(parser, mount.ownerDocument as unknown as FakeDocument),
      connectInput(handler: TerminalInputHandler) {
        claim = handler
        return { dispose() {} }
      },
    }
    const { textarea } = terminal
    mount.append(textarea as unknown as HTMLTextAreaElement)
    const input = connectInput(terminal as unknown as Terminal, port)
    textarea.addEventListener('input', () => {
      const data = textarea.value
      if (claim({ type: 'text', data }) === 'pass') parser.sendInput(data)
      textarea.value = ''
    })
    textarea.addEventListener('keydown', (event) => parser.key(stroke(event.code)))
    const output = parserOutput(
      () => parser.reset(),
      () => parser.reset(),
    )
    return Object.assign(output, input, {
      mount,
      async write(chunk: Uint8Array) {
        parser.write(chunk)
      },
      visibleLines: () => [],
      release() {},
      show() {},
      dispose() {
        input.dispose()
        textarea.remove()
      },
    })
  })
}

test.each(['Ctrl-C', 'Ctrl then c'])(
  'promotion cancels a queued command with %s and types a fresh one outside the old Kitty mode',
  async (cancel) => {
    const { session, view, presence, opened, boots, platform } = await follower()
    const parser = await TerminalSession.create()
    const leader = view.terminal('console')
    view.publish({ console: leader.id, extras: [] })
    view.grant(leader)
    presence.follow()
    await opened
    const probing = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const probe = platform.probeRuntimeSupport
    platform.probeRuntimeSupport = async () => {
      probing.resolve()
      await proceed.promise
      return probe()
    }
    useParser(parser)
    const page = consolePage(session)
    try {
      page.attach()
      await page.start()
      page.primary.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
      leader.push(bytes('\x1b[>31u\x1b[?1h\x1b[?2004h'))
      await session.console.ready
      const input = page.primary.querySelector('textarea')!
      const doc = input.ownerDocument
      expect(doc.activeElement).toBe(input)
      const button = (label: string) =>
        page.row.findFirst((item) => item.textContent === label) as unknown as HTMLButtonElement
      const ctrl = button('Ctrl')
      ctrl.click()
      expect(ctrl.ariaPressed).toBe('true')
      using typed = spyOn(session, 'writeInput')
      const ready = changed(session, () => session.state.phase === Phase.Ready)
      presence.rejoin()
      await probing.promise
      expect(doc.activeElement).toBe(input)
      expect(ctrl.ariaPressed).toBe('false')
      page.type('echo stale\r')
      if (cancel === 'Ctrl-C') button('Ctrl-C').click()
      else {
        ctrl.click()
        expect(ctrl.ariaPressed).toBe('true')
        page.type('c')
        expect(ctrl.ariaPressed).toBe('false')
      }
      // An outgoing keyboard release can still arrive from the old parser.
      parser.sendInput('old release')
      button('↑').click()
      page.type('echo ')
      input.dispatchEvent(
        Object.assign(new FakeEvent('paste'), {
          clipboardData: { getData: () => 'fresh' },
        }),
      )
      input.dispatchEvent(new FakeEvent('compositionstart'))
      input.value = '新'
      input.dispatchEvent(Object.assign(new FakeEvent('compositionend'), { data: '新' }))
      input.dispatchEvent(new FakeEvent('keydown', { key: 'Enter', code: 'Enter' }))
      expect(typed).not.toHaveBeenCalled()
      // A fresh latch belongs to this local boot even when the parser resets between taps.
      ctrl.click()
      expect(ctrl.ariaPressed).toBe('true')
      proceed.resolve()
      await ready
      const tty = boots[0]!.consoleHandle
      expect(session.console.readiness).toBe(ShellReadiness.Starting)
      tty.pushOutput(bytes(LINE_EDITOR_READS))
      await session.console.ready
      expect(doc.activeElement).toBe(input)
      expect(ctrl.ariaPressed).toBe('true')
      page.type('a')
      expect(ctrl.ariaPressed).toBe('false')
      page.type('c')
      await session.writeInput(bytes('barrier'))
      const held = ['\x1b[A', 'echo ', 'fresh', '新', '\r']
      const live = ['\x01', 'c', 'barrier']
      expect(tty.writes).toEqual([held.join('')].concat(live).map(bytes))
      expect(typed.mock.calls.map(([chunk]) => chunk)).toEqual(
        ['\x03'].concat(held, live).map(bytes),
      )
      expect(leader.writes).toBeEmpty()
    } finally {
      proceed.resolve()
      setFakeTerminalOpener()
      await page[Symbol.asyncDispose]().finally(() => parser.dispose())
    }
  },
)

test('handing the same textarea back keeps in-progress IME text out of Console', async () => {
  const { view, session, terminal, calls, doc, borrow } = await consoleInput()
  view.focus()
  const field = borrow()
  try {
    const { textarea } = terminal
    field.type({ type: 'text', data: 'echo ' })
    textarea.dispatchEvent(new FakeEvent('compositionstart'))
    textarea.value = 'ni'
    textarea.dispatchEvent(new FakeEvent('input', { isComposing: true }))
    field.handTo(view)
    expect(doc.activeElement).toBe(textarea)
    expect(calls).toEqual(['input echo '])
    expect(textarea.value).toBe('ni')
  } finally {
    field.remove()
    view.dispose()
    session.dispose()
  }
})

const Reset = {
  Before: 'before reset',
  Between: 'across reset',
  During: 'during reset',
  After: 'after reset',
} as const
const CompositionInput = 'insertCompositionText'
const TextInput = 'insertText'
const commitOrders = [
  { outcome: 'final composing input', update: true, result: '你', tail: '' },
  { outcome: 'trailing composition input', update: true, result: '你', tail: CompositionInput },
  { outcome: 'trailing plain input', update: true, result: '你', tail: TextInput },
  { outcome: 'end replaces preedit', update: false, result: '你', tail: TextInput },
  { outcome: 'cancel with stale preedit', update: false, result: '', tail: '' },
  { outcome: 'cancel with empty update', update: true, result: '', tail: CompositionInput },
]

async function borrowedIme(armCtrl = false) {
  const { view, session, terminal, calls, doc, borrow } = await consoleInput()
  const { textarea } = terminal
  const controller = createDomInputController({
    session,
    textarea: textarea as unknown as HTMLTextAreaElement,
    signal: new AbortController().signal,
    onError(error) {
      throw error
    },
  })

  function edit(data: string, inputType = CompositionInput, isComposing = true) {
    textarea.value = data
    textarea.dispatchEvent(
      Object.assign(new FakeEvent('input', { isComposing }), { inputType, data }),
    )
  }

  function end(result: string, update = true) {
    if (update) edit(result)
    textarea.dispatchEvent(Object.assign(new FakeEvent('compositionend'), { data: result }))
  }

  session.write('\x1b[>31u\x1b[?2004h')
  view.focus()
  const field = borrow()
  textarea.dispatchEvent(
    Object.assign(new FakeEvent('paste'), { clipboardData: { getData: () => 'ready' } }),
  )
  field.keys.press('Enter')
  if (armCtrl) field.keys.toggleControl()
  textarea.dispatchEvent(new FakeEvent('compositionstart'))
  edit('ni')
  return {
    calls,
    textarea,
    view,
    edit,
    end,
    reset(during?: () => void) {
      expect(calls).toBeEmpty()
      field.handTo(view, () => {
        // Terminal.reset() resets its DOM controller before resetting the parser.
        controller.resetTransientState()
        session.reset()
        during?.()
      })
      expect(doc.activeElement).toBe(textarea)
    },
    [Symbol.dispose]() {
      field.remove()
      controller.dispose()
      view.dispose()
      session.dispose()
    },
  }
}

const accepted = ['input ready', 'input \r']

type BorrowedIme = Awaited<ReturnType<typeof borrowedIme>>

/** Chromium can end the edit on the key release without sending compositionend. */
function deletePreedit(ime: BorrowedIme, key: string, remaining: string, code = key) {
  const { textarea } = ime
  textarea.dispatchEvent(
    new FakeEvent('keydown', { key: 'Process', code, keyCode: 229, isComposing: true }),
  )
  const inputType = key === 'Delete' ? 'deleteContentForward' : 'deleteContentBackward'
  textarea.dispatchEvent(Object.assign(new FakeEvent('beforeinput'), { inputType }))
  ime.edit(remaining)
  return (isComposing: boolean) =>
    textarea.dispatchEvent(new FakeEvent('keyup', { key, code, isComposing }))
}

function typeLine(ime: BorrowedIme) {
  const { textarea } = ime
  const x = { key: 'x', code: 'KeyX' }
  if (textarea.dispatchEvent(new FakeEvent('keydown', x))) ime.edit('x', TextInput, false)
  textarea.dispatchEvent(new FakeEvent('keyup', x))
  const enter = { key: 'Enter', code: 'Enter' }
  textarea.dispatchEvent(new FakeEvent('keydown', enter))
  textarea.dispatchEvent(new FakeEvent('keyup', enter))
}

test.each([
  { key: 'Delete', code: 'Delete' },
  { key: 'Backspace', code: 'Backspace' },
  { key: 'Delete', code: 'NumpadDecimal' },
  { key: 'Backspace', code: 'CapsLock' },
])('$code releases as $key without swallowing x or Enter', async ({ key, code }) => {
  using ime = await borrowedIme()
  const release = deletePreedit(ime, key, '', code)
  release(false)
  typeLine(ime)
  ime.reset()
  expect(ime.calls).toEqual(accepted.concat('input x', 'input \r'))
})

test('a physical Delete released as a letter leaves the draft with the IME', async () => {
  using ime = await borrowedIme()
  const { textarea } = ime
  textarea.dispatchEvent(
    new FakeEvent('keydown', { key: 'Process', code: 'Delete', keyCode: 229, isComposing: true }),
  )
  ime.edit('niq')
  textarea.dispatchEvent(new FakeEvent('keyup', { key: 'q', code: 'Delete' }))
  ime.end('', false)
  typeLine(ime)
  ime.reset()
  expect(ime.calls).toEqual(accepted.concat('input x', 'input \r'))
})

test.each([Reset.Before, Reset.After])(
  'a partial Delete released %s leaves the draft with the IME',
  async (when) => {
    using ime = await borrowedIme()
    const release = deletePreedit(ime, 'Delete', 'i')
    if (when === Reset.After) ime.reset()
    release(true)
    ime.end('你')
    if (when === Reset.Before) ime.reset()
    expect(ime.calls).toEqual(accepted.concat('input 你'))
  },
)

test.each([Reset.Before, Reset.After])(
  'a Backspace released %s keeps the remaining space once',
  async (when) => {
    using ime = await borrowedIme()
    ime.edit('x ')
    const release = deletePreedit(ime, 'Backspace', ' ')
    if (when === Reset.After) ime.reset()
    release(false)
    typeLine(ime)
    if (when === Reset.Before) ime.reset()
    expect(ime.calls).toEqual(accepted.concat('input  ', 'input x', 'input \r'))
  },
)

test('cancelling a partially deleted composition before keyup drops its remainder', async () => {
  using ime = await borrowedIme()
  const release = deletePreedit(ime, 'Delete', 'i')
  ime.reset()
  ime.end('', false)
  release(false)
  typeLine(ime)
  expect(ime.calls).toEqual(accepted.concat('input x', 'input \r'))
})

for (const when of Object.values(Reset)) {
  test.each(commitOrders)(`borrowed IME ${when}: $outcome`, async ({ update, result, tail }) => {
    using ime = await borrowedIme(true)
    const { calls, textarea, view, edit, end } = ime
    if (when === Reset.Before || when === Reset.Between) end(result, update)
    if (when === Reset.Before && tail) edit(result, tail, false)
    ime.reset(() => {
      if (when === Reset.During) end(result, update)
    })
    if (when === Reset.After) {
      expect(calls).toEqual(accepted)
      end(result, update)
    }
    if (when !== Reset.Before && tail) edit(result, tail, false)
    const sent = result ? accepted.concat('input 你') : accepted
    expect(calls).toEqual(sent)
    expect(view.keys.controlArmed).toBe(true)
    view.keys.toggleControl()

    // A new soft keystroke can immediately repeat the committed character.
    textarea.dispatchEvent(new FakeEvent('keydown', { key: 'Unidentified', code: '' }))
    edit('你', TextInput, false)
    textarea.dispatchEvent(new FakeEvent('keyup', { key: 'Unidentified', code: '' }))
    textarea.dispatchEvent(new FakeEvent('keydown', { key: 'x', code: 'KeyX' }))
    textarea.dispatchEvent(new FakeEvent('keyup', { key: 'x', code: 'KeyX' }))
    expect(calls).toEqual(sent.concat('input 你', 'input x'))

    // The next composition belongs entirely to Ghostty, even in the same task.
    textarea.dispatchEvent(new FakeEvent('compositionstart'))
    end('新')
    expect(calls).toEqual(sent.concat('input 你', 'input x', 'input 新'))
  })
}

test.each(['你', ''])(
  'reset ends the edit silently before the browser inserts "%s"',
  async (text) => {
    using ime = await borrowedIme()
    ime.reset()
    expect(ime.textarea.value).toBe('')
    if (text) ime.edit(text, TextInput, false)
    ime.textarea.dispatchEvent(new FakeEvent('keydown', { key: 'x', code: 'KeyX' }))
    expect(ime.calls).toEqual(accepted.concat(text ? ['input 你', 'input x'] : ['input x']))
  },
)

test.each([
  { text: '你', beforeInput: true },
  { text: 'x', beforeInput: false },
])(
  'a fresh soft edit can insert "$text" immediately after a commit',
  async ({ text, beforeInput }) => {
    using ime = await borrowedIme()
    ime.reset()
    ime.end('你')
    if (beforeInput) {
      ime.textarea.dispatchEvent(
        Object.assign(new FakeEvent('beforeinput'), { inputType: TextInput, data: text }),
      )
    }
    ime.edit(text, TextInput, false)
    expect(ime.calls).toEqual(accepted.concat('input 你', 'input ' + text))
  },
)
