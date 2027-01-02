import { expect, spyOn, test } from 'bun:test'
import type { TerminalFrame } from '@waffle-os/runtime/workspaces'
import { TerminalSession, type Terminal, type TerminalDataEvent } from 'ghostty-webgpu'
import { createDomInputController } from '../../node_modules/ghostty-webgpu/dist/dom/input.js'
import {
  CAPTURE_DEFERRED,
  INITIAL_GRID,
  type TerminalGeometry,
  type TerminalDisplay,
} from '../../src/session/terminal-display'
import { INPUT_MARK, PROMPT_MARK, type PromptRequest } from '../../src/session/terminals/prompt'
import { PromptReader } from '../../src/session/terminals/prompt-reader'
import { TerminalStyles } from '../../src/terminal/appearance'
import { PreparedTerminal, Proposals } from '../../src/terminal/parser'
import { TerminalPicture } from '../../src/terminal/picture'
import { mountView, type MirrorStart } from '../../src/terminal/view'
import { FakeDocument, FakeEvent } from './wm/fake-dom'

const encode = (text: string) => new TextEncoder().encode(text)
const query = encode('\x1b[6n')
const grid = { cols: 92, rows: 30 }
const fit = { cols: 111, rows: 32 }

/** Native parser, encoder and replies. Only the DOM surface and submission are manual. */
async function host(
  mount: HTMLElement,
  styles: TerminalStyles,
  start?: MirrorStart,
  prompts?: PromptRequest[],
) {
  const sizes = new Proposals(INITIAL_GRID, start?.proposal)
  const session = await TerminalSession.create({
    state: start?.frame.state,
    serializable: true,
    appearance: { grid: { columns: start?.frame.cols ?? 80, rows: start?.frame.rows ?? 24 } },
  })
  const element = mount.ownerDocument.createElement('div')
  const textarea = mount.ownerDocument.createElement('textarea')
  element.append(textarea)
  let draw: (() => void) | undefined
  let submitted: { nativeRevision: number; lines: string[] } | undefined
  const surface = Promise.withResolvers<'ready'>()
  const terminal = {
    element,
    textarea,
    inputModes: session,
    get appearance() {
      return session.appearance
    },
    get submittedFrame() {
      return submitted
    },
    visibleLines: () => submitted?.lines ?? [],
    prepareSurface: () => surface.promise,
    onText(listener: () => void) {
      draw = listener
      return {
        dispose: () => {
          draw = undefined
        },
      }
    },
    open: () => Promise.resolve(mount.append(element)),
    focus: () => textarea.focus(),
    setAccessibleLabel() {},
    onData: (handler: (event: TerminalDataEvent) => void) => session.on('data', handler),
    connectInput: () => ({ dispose() {} }),
    geometry: () => session.geometry(),
    measureTexts: session.measureTexts.bind(session),
    readLogicalLine: session.readLogicalLine.bind(session),
    lineCount: session.lineCount.bind(session),
    writeAndReadGeometry: session.writeAndReadGeometry.bind(session),
    key: session.key.bind(session),
    reset: session.reset.bind(session),
    write: session.write.bind(session),
    writeBatched: (bytes: Uint8Array) => Promise.resolve(session.write(bytes)),
    setAppearance: session.setAppearance.bind(session),
    serializeState: session.serializeState.bind(session),
    moveTo: () => Promise.resolve(),
    dispose() {
      element.remove()
      session.dispose()
    },
  }
  const parser = new PreparedTerminal(
    mount,
    terminal as unknown as Terminal,
    styles.snapshot(),
    styles,
    sizes,
    start?.grant,
    prompts && new PromptReader((request) => prompts.push(request)),
  )
  await parser.open()
  return {
    parser,
    session,
    sizes,
    element,
    surface,
    submit(nativeRevision = session.revision) {
      const lines = session.readLines(0, 1).map((line) => line.text.trimEnd())
      submitted = { nativeRevision, lines }
      draw?.()
    },
  }
}

async function setup(prompts?: PromptRequest[]) {
  const doc = new FakeDocument()
  const mount = doc.body as unknown as HTMLElement
  const styles = new TerminalStyles()
  const initial = await host(mount, styles, undefined, prompts)
  const input: string[] = []
  const replies: string[] = []
  const offered: TerminalGeometry[] = []
  const record = (target: string[]) => (bytes: Uint8Array) => {
    target.push(new TextDecoder().decode(bytes))
    return Promise.resolve()
  }
  let active = initial
  let destination = mount
  const callbacks = {
    currentMount: () => destination,
    attached: () => true,
    canReply: () => true,
    writeInput: record(input),
    writeReply: record(replies),
    controlChanged() {},
    resize: (cols: number, rows: number) => {
      offered.push({ cols, rows })
    },
    report(error: unknown) {
      throw error
    },
  }
  return {
    initial,
    input,
    replies,
    offered,
    record,
    doc,
    adopt: () =>
      mountView(initial.parser, callbacks, async (parent, start) => {
        active = await host(parent, styles, start, prompts)
        return active.parser
      }),
    move: (to: HTMLElement) => {
      destination = to
    },
    current: () => active,
  }
}

test('first shell keeps one provisional reply owner through adoption and applies only effective sizes', async () => {
  const { initial, replies, offered, record, adopt } = await setup()
  const { parser, sizes } = initial
  const staged: string[] = []
  parser.bindReply(record(staged))
  sizes.offer(fit)
  await parser.write(query)
  const view = adopt()
  try {
    await view.write(query)
    expect(replies).toBeEmpty()
    expect(staged).toEqual(['\x1b[1;1R', '\x1b[1;1R'])
    parser.bindReply(undefined)
    view.applySize(grid)
    expect(view.geometry()).toMatchObject({ columns: grid.cols, rows: grid.rows })
    expect(view.proposal()).toEqual(fit)
    expect(offered).toEqual([fit])
    expect(view.serialize(fit)).toBeUndefined()
    expect(view.serialize(grid)).toBeInstanceOf(Uint8Array)
    await view.write(query)
    expect(replies).toEqual(['\x1b[1;1R'])
    parser.clear()
    expect(view.serialize(INITIAL_GRID)).toBeInstanceOf(Uint8Array)
    expect(view.proposal()).toEqual(fit)
    await view.write(encode('\x1b]2;' + 'x'.repeat(4097)))
    expect(view.serialize(INITIAL_GRID)).toBe(CAPTURE_DEFERRED)
    await view.write(encode('\x07'))
    expect(view.serialize(INITIAL_GRID)).toBeInstanceOf(Uint8Array)
  } finally {
    view.dispose()
  }
})

function cut(): TerminalFrame {
  return { ...grid, generation: 3, at: 42, isCut: true, isCurrent: true, bytes: new Uint8Array() }
}

test('a prompt spans first-window adoption but cannot start a lookup from mirror replay', async () => {
  const requests: PromptRequest[] = []
  const { initial, adopt } = await setup(requests)
  const mark = encode(
    `\x1b]${PROMPT_MARK}'/home/user/repo'\x07\r\n~/repo ${INPUT_MARK}\x1b]133;B\x07 `,
  )
  await initial.parser.write(mark.subarray(0, 5))
  const view = adopt()
  try {
    await view.write(mark.subarray(5))
    expect(requests.map((request) => request.cwd)).toEqual(['/home/user/repo'])
    expect(requests[0]!.signal.aborted).toBe(false)
    // A key defers directory work even before the shell echoes the edit.
    expect(requests[0]!.lastEdit()).toBe(0)
    view.keys.press('ArrowUp')
    expect(requests[0]!.lastEdit()).toBeGreaterThan(0)
    const grant = new AbortController()
    await view.frame({ ...cut(), bytes: mark }, grant.signal)
    expect(requests[0]!.signal.aborted).toBe(true)
    expect(requests).toHaveLength(1)
    grant.abort()
    view.clear()
    await view.write(mark)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.signal.aborted).toBe(false)
    await view.write(encode('\x1b[?1049h'))
    expect(requests[1]!.signal.aborted).toBe(true)
  } finally {
    view.dispose()
  }
})

test('a snapshot and a bulk edit see Bash columns while the leader shows Git', async () => {
  const requests: PromptRequest[] = []
  const { initial, adopt } = await setup(requests)
  const view = adopt()
  const row = () => initial.session.readLines(1, 2)[0]!.text
  try {
    view.applySize(grid)
    await view.write(
      encode(`\x1b]${PROMPT_MARK}'/home/user/repo'\x07\r\n~/repo ❯\x1b]133;B\x07 echo`),
    )
    requests[0]!.update('repo main ')
    expect(row()).toBe('repo main ❯ echo')
    const state = view.serialize(grid)
    if (!state) throw new Error('Missing terminal state')
    const copy = await TerminalSession.create({ state })
    try {
      expect(copy.readLines(1, 2)[0]!.text).toBe('~/repo ❯ echo')
    } finally {
      copy.dispose()
    }
    expect(row()).toBe('repo main ❯ echo')
    await view.write(encode('x'.repeat(4096)))
    expect(requests[0]!.signal.aborted).toBe(true)
    expect(initial.session.readLogicalLine(initial.session.lineCount() - 1)?.text).toBe(
      '~/repo ❯ echo' + 'x'.repeat(4096),
    )
  } finally {
    view.dispose()
  }
})

test('a held restore continues once and a gap rotates its input, grid and focus without answering', async () => {
  const { initial, input, replies, current, adopt, move, doc } = await setup()
  initial.sizes.offer(fit)
  const view = adopt()
  const display: TerminalDisplay = view
  const first = new AbortController()
  const second = new AbortController()
  try {
    view.applySize(grid)
    const prefix = encode('banner\x1b[?1049h\x1b[?2026h\x1b[?1')
    await view.write(prefix)
    const state = view.serialize(grid)
    if (!(state instanceof Uint8Array)) throw new Error('Expected a terminal checkpoint')
    const suffix = encode('h\x1b[?2004h\x1b[6n')
    const start = { ...grid, at: prefix.length, generation: 1 }
    await display.frame(
      { ...start, isCut: false, state, format: 'fixture', bytes: suffix, isCurrent: false },
      first.signal,
    )
    const old = view.keys
    view.setInputEnabled(true)
    old.press('ArrowUp')
    expect(input).toBeEmpty()
    expect(current().element.style.opacity).toBe('0')
    await display.frame(
      {
        ...start,
        at: prefix.length + suffix.length,
        bytes: new Uint8Array(),
        isCut: false,
        isCurrent: true,
      },
      first.signal,
    )
    expect(view.grant).toBe(first.signal)
    expect(current().element.style.opacity).toBe('0')
    old.press('ArrowUp')
    expect(input).toEqual(['\x1bOA'])
    const quit = encode('\x1b[?2026l\x1b[?1049l!\x1b[6n')
    await display.frame(
      { ...start, at: prefix.length + suffix.length, bytes: quit, isCut: false, isCurrent: true },
      first.signal,
    )
    current().submit()
    expect(current().element.style.opacity).toBe('')
    expect(current().session.readLines(0, 1)[0]?.text.trimEnd()).toBe('banner!')
    expect(replies).toBeEmpty()
    old.toggleControl()
    first.abort()
    expect(old.controlArmed).toBe(false)
    const target = doc.createElement('div') as unknown as HTMLElement
    move(target)
    await display.frame(cut(), second.signal)
    expect(view.mount).toBe(target)
    expect(view.grant).toBe(second.signal)
    expect(view.keys).not.toBe(old)
    expect(view.proposal()).toEqual(fit)
    old.press('ArrowUp')
    view.keys.press('ArrowUp')
    expect(input).toEqual(['\x1bOA', '\x1b[A'])
    expect(current().session.readLines(0, 1)[0]?.text.trimEnd()).toBe('')
  } finally {
    view.dispose()
  }
})

test.each([false, true])(
  'promotion keeps the borrowed field and retires unfinished typing (editing %s)',
  async (editing) => {
    const { adopt, doc, replies } = await setup()
    const view = adopt()
    const grant = new AbortController()
    try {
      await view.frame(cut(), grant.signal)
      view.focus()
      const field = view.inputField()
      if (editing) field.dispatchEvent(new FakeEvent('compositionstart') as unknown as Event)
      const move = view.moveTo(
        doc.createElement('div') as unknown as HTMLElement,
        new AbortController().signal,
      )
      grant.abort()
      await expect(move).rejects.toThrow()
      expect(doc.activeElement).toBe(
        editing ? null : (field as unknown as typeof doc.activeElement),
      )
      view.clear()
      expect(view.grant).toBeUndefined()
      expect(view.inputField()).toBe(field)
      expect(view.serialize(INITIAL_GRID)).toBeInstanceOf(Uint8Array)
      await view.write(query)
      expect(replies).toEqual(['\x1b[1;1R'])
    } finally {
      view.dispose()
    }
  },
)

test('a revoked held submission stays covered until the promoted parser submits its reset', async () => {
  const { adopt, current } = await setup()
  const view = adopt()
  const grant = new AbortController()
  try {
    await view.frame({ ...cut(), bytes: encode('\x1b[?2026hold') }, grant.signal)
    const { element, session, submit } = current()
    const revision = session.revision
    expect(element.style.opacity).toBe('0')
    grant.abort()
    submit(revision)
    expect(element.style.opacity).toBe('0')
    expect(view.visibleLines()).toBeEmpty()
    view.clear()
    submit(revision)
    expect(element.style.opacity).toBe('0')
    await view.write(encode('local'))
    submit()
    expect(element.style.opacity).toBe('')
    expect(view.visibleLines()).toEqual(['local'])
  } finally {
    view.dispose()
  }
})

test('a failed replacement keeps the retired picture covered through local reset', async () => {
  const { adopt, current } = await setup()
  const view = adopt()
  const first = new AbortController()
  try {
    await view.frame({ ...cut(), bytes: encode('retired') }, first.signal)
    const { element, submit } = current()
    submit()
    expect(element.style.opacity).toBe('')
    first.abort()
    const invalid = { ...cut(), isCut: false, state: Uint8Array.of(1) }
    await expect(view.frame(invalid, new AbortController().signal)).rejects.toThrow()
    expect(element.style.opacity).toBe('0')
    expect(view.visibleLines()).toBeEmpty()
    view.clear()
    expect(element.style.opacity).toBe('0')
    submit()
    expect(element.style.opacity).toBe('')
  } finally {
    view.dispose()
  }
})

// No frame runs unless the test advances it. The simulated GPU never recovers.
test.each(['hidden', 'covered', 'hide', 'abort', 'release', 'dispose', 'paint'])(
  'a mirror can retire at EOF without waiting for a lost surface (%s)',
  async (action) => {
    const { adopt, doc, current } = await setup()
    const page = doc.defaultView
    Object.assign(page, {
      requestAnimationFrame: page.setTimeout.bind(page),
      cancelAnimationFrame: page.clearTimeout.bind(page),
    })
    const view = adopt()
    const grant = new AbortController()
    try {
      await view.frame(cut(), grant.signal)
      using prepare = spyOn(current().parser.terminal, 'prepareSurface')
      current().submit()
      Object.assign(current().element, { checkVisibility: () => action !== 'covered' })
      Object.assign(doc, { hidden: action === 'hidden' })
      const finished = view.finish(grant.signal)
      const skip = action === 'hidden' || action === 'covered'
      expect(prepare).toHaveBeenCalledTimes(skip ? 0 : 1)
      expect(page.pendingTimers).toBe(skip ? 0 : 1)
      if (action === 'hide') doc.body.dispatchEvent(new FakeEvent('visibilitychange'))
      if (action === 'abort') grant.abort()
      if (action === 'release') view.release()
      if (action === 'dispose') view.dispose()
      if (action === 'paint') {
        expect(page.runTimers()).toBe(1)
        expect(page.runTimers()).toBe(1)
      }
      await finished
      expect(page.pendingTimers).toBe(0)
      expect(page.listenerCount('pagehide')).toBe(0)
      expect(doc.body.listenerCount('visibilitychange')).toBe(0)
    } finally {
      view.dispose()
    }
  },
)

test.each(['abort', 'promote', 'dispose'])(
  'a late surface preparation cannot complete after %s',
  async (action) => {
    const { adopt, current } = await setup()
    const view = adopt()
    const grant = new AbortController()
    try {
      await view.frame(cut(), grant.signal)
      const { surface } = current()
      const preparing = view.prepare()
      if (action === 'dispose') view.dispose()
      else grant.abort()
      if (action === 'promote') view.clear()
      surface.resolve('ready')
      await expect(preparing).rejects.toThrow()
    } finally {
      view.dispose()
    }
  },
)

test.each([1, 2])('fallback text uses the displayed CSS cell height at DPR %i', (pixelRatio) => {
  const mount = new FakeDocument().body
  const surface = Promise.withResolvers<'ready'>()
  const terminal = {
    appearance: {
      grid: { cellHeight: 16 },
      theme: {},
      font: { weight: 400, size: 16, family: 'monospace' },
    },
    submittedFrame: { grid: { cellHeight: 24, pixelRatio } },
    releaseSurface: () => 'released',
    prepareSurface: () => surface.promise,
  }
  const picture = new TerminalPicture(
    terminal as unknown as Terminal,
    () => mount as unknown as HTMLElement,
    (error) => {
      throw error
    },
    () => ['visible'],
  )
  try {
    picture.release()
    picture.show()
    const row = mount.children[0]!
    expect(row.textContent).toBe('visible')
    expect(row.style.lineHeight).toBe('24px')
  } finally {
    picture.dispose()
    surface.resolve('ready')
  }
})

test.each([
  { event: 'a delayed paste' },
  { event: 'Shift before replacement', beforeGap: true },
  { event: 'Shift after replacement', afterGap: true },
  { event: 'a new Ctrl+V', freshFirst: true },
])(
  'paste ownership survives textarea replacement with $event',
  async ({ beforeGap, afterGap, freshFirst }) => {
    const { adopt, current, input } = await setup()
    const view = adopt()
    const old = new AbortController()
    const owner = new AbortController()
    const shortcut = () =>
      new FakeEvent('keydown', { ctrlKey: true, key: 'v', code: 'KeyV', keyCode: 86 })
    const shift = () =>
      new FakeEvent('keydown', { shiftKey: true, key: 'Shift', code: 'ShiftLeft' })
    try {
      await view.frame(cut(), old.signal)
      view.focus()
      const before = view.inputField()
      before.dispatchEvent(shortcut() as unknown as Event)
      if (beforeGap) before.dispatchEvent(shift() as unknown as Event)
      old.abort()
      await view.frame(cut(), owner.signal)
      view.focus()
      const textarea = view.inputField()
      expect(textarea).not.toBe(before)
      const controller = createDomInputController({
        session: current().session,
        textarea,
        signal: owner.signal,
        onError(error) {
          throw error
        },
      })
      const paste = (data: string) => {
        const event = Object.assign(new FakeEvent('paste'), {
          clipboardData: { getData: () => data },
        })
        textarea.dispatchEvent(event as unknown as Event)
      }
      try {
        if (afterGap) textarea.dispatchEvent(shift() as unknown as Event)
        if (freshFirst) textarea.dispatchEvent(shortcut() as unknown as Event)
        paste(freshFirst ? 'fresh' : 'retired')
        const accepted = freshFirst ? ['fresh'] : []
        expect(input).toEqual(accepted)

        // Repeated retirements cannot cancel the menu paste after the shortcut was consumed.
        view.setInputEnabled(false)
        view.setInputEnabled(false)
        view.setInputEnabled(true)
        view.focus()
        paste('menu')
        textarea.dispatchEvent(shortcut() as unknown as Event)
        paste('next')
        textarea.dispatchEvent(
          new FakeEvent('keydown', { key: 'x', code: 'KeyX' }) as unknown as Event,
        )
        expect(input).toEqual(accepted.concat('menu', 'next', 'x'))
      } finally {
        controller.dispose()
      }
    } finally {
      view.dispose()
    }
  },
)
