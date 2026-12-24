import { expect, test } from 'bun:test'
import type { View } from '../../src/terminal/terminal'
import { TerminalTransfers, type TerminalClient } from '../../src/ui/terminal-transfer'
import { DesktopOutputs, followDesktopFocus, type DesktopOutput } from '../../src/ui/shell/outputs'
import { LayoutMode, MAIN_OUTPUT, WindowStateKey, WmCommandKind as Command } from '../../src/wm'
import { defaultWindowParts } from '../../src/wm/defaults'
import {
  createSecondaryDesktop,
  nextMacrotask,
  stubDesktopWindowApis,
} from './ui/desktop-test-helpers'
import { FakeEvent, type FakeElement } from './wm/fake-dom'
import { addTerminal, createViews, fakeFooter, rectOf } from './wm/harness'

const SIDE = 'desktop-2'
const THIRD = 'desktop-3'
const ID = 'terminal-1'
const element = (node: FakeElement) => node as unknown as HTMLElement
const settle = async () => {
  await nextMacrotask()
  await new Promise<void>((resolve) => setImmediate(resolve))
}

/** The real engine, views, and DesktopOutputs. Only the terminal decides when its two promises settle. */
function setup(enabled = (_id: string) => true) {
  const h = createViews()
  stubDesktopWindowApis(h.doc)
  const clients = new Map<string, TerminalClient>()
  const { engine, views } = h
  const outputs = new DesktopOutputs(element(h.root), h.abort.signal)
  const main = outputs.main
  const transfers = new TerminalTransfers({ engine, views, outputs }, clients, enabled)
  const attach = (_id: string) => {
    const sec = createSecondaryDesktop(h.doc)
    const { output: side } = outputs.attach(sec.child, engine, views, {
      ...defaultWindowParts,
      footer: fakeFooter(h),
    })
    return { side, close: sec.close }
  }
  const { side, close } = attach(SIDE)
  const add = (id: string) => {
    const { mount } = h.mount(addTerminal(id))
    const moves: { next: HTMLElement; signal: AbortSignal; done: PromiseWithResolvers<void> }[] = []
    const drawings: PromiseWithResolvers<void>[] = []
    const events: string[] = []
    const pictures: string[] = []
    const view = {
      moveTo(next: HTMLElement, signal: AbortSignal) {
        const done = Promise.withResolvers<void>()
        moves.push({ next, signal, done })
        return done.promise
      },
      prepare() {
        const draw = Promise.withResolvers<void>()
        drawings.push(draw)
        return draw.promise
      },
      focus: () => events.push('focus'),
      retireRoute: () => events.push('retire'),
      covered: () => events.push('covered'),
      reveal: () => events.push('revealed'),
      release: () => pictures.push('released'),
      show: () => pictures.push('shown'),
    }
    const term: TerminalClient = {
      id,
      mount: element(mount),
      field: undefined,
      view: view as unknown as View,
    }
    clients.set(id, term)
    const choose = (target: DesktopOutput) => transfers.choose(id, term.mount, target)
    const finish = async () => {
      moves.at(-1)!.done.resolve()
      await settle()
      drawings.at(-1)!.resolve()
      await settle()
    }
    return { term, moves, drawings, events, pictures, choose, finish }
  }
  return { h, main, side, clients, transfers, add, close, attach, ...add(ID) }
}

test('the same view moves by identity before calibration, then by grip, only after final drawing', async () => {
  const { h, side, transfers, term, moves, drawings, events, choose, finish } = setup()
  const { engine, views } = h
  const original = term.mount
  engine.run([{ kind: Command.SetLayout, output: SIDE, layout: LayoutMode.Tiling }])
  choose(side)
  choose(side)
  expect(moves).toHaveLength(1)
  const first = moves[0]!
  expect(first.next.inert).toBe(true)
  expect(side.stage.contains(first.next)).toBe(true)
  expect(views.mountOf(ID)).toBe(original)
  first.done.resolve()
  await settle()
  expect(engine.get(ID)?.output).toBe(SIDE)
  expect(views.mountOf(ID)).toBe(first.next)
  expect(original.isConnected).toBe(false)
  expect(first.next.inert).toBe(true)
  expect(events).toEqual(['covered'])
  drawings[0]!.resolve()
  await settle()
  expect(first.next.inert).toBe(false)
  expect(events).toEqual(['covered', 'revealed', 'focus'])
  const valid = () => views.mountOf(ID) === first.next
  transfers.drop({
    source: SIDE,
    destination: MAIN_OUTPUT,
    windowId: ID,
    mount: first.next,
    corner: { x: 31, y: 60 },
    valid,
  })
  await finish()
  expect(rectOf(h, ID)).toMatchObject({ x: 31, y: 60 })
  expect(engine.focusedId).toBe(ID)
  expect(engine.layoutOf(SIDE)).toBe(LayoutMode.Tiling)
  expect(engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Floating)
  expect(term.mount.ownerDocument).toBe(original.ownerDocument)
  expect(events.slice(-3)).toEqual(['covered', 'revealed', 'focus'])
  transfers.choose(ID, original, side)
  expect(moves).toHaveLength(2)
})

test('a terminal that stays covered gives its picture up, except on another desktop', async () => {
  const { h, side, transfers, add, pictures, choose, finish } = setup()
  const { engine, views } = h
  const page = h.doc.defaultView
  const front = add('terminal-2')
  const show = (id: string) => {
    engine.run([{ kind: Command.Focus, id }])
    engine.frame.flush()
    transfers.followShown(ID)
  }
  show('terminal-2')
  engine.run([{ kind: Command.ToggleState, id: 'terminal-2', state: WindowStateKey.Maximized }])
  engine.frame.flush()
  transfers.followShown(ID)
  expect(pictures.at(-1)).not.toBe('released')

  // Back in time: the picture is still there, and nothing takes it later.
  show(ID)
  page.runTimers()
  expect(pictures).not.toContain('released')

  show('terminal-2')
  page.runTimers()
  expect(pictures.at(-1)).toBe('released')
  show(ID)
  expect(pictures.at(-1)).toBe('shown')

  const released = () => pictures.filter((what) => what === 'released').length
  choose(side)
  show('terminal-2')
  page.runTimers()
  expect(released()).toBe(1)
  await finish()
  expect(engine.get(ID)?.output).toBe(SIDE)

  front.choose(side)
  await front.finish()
  engine.frame.flush()
  transfers.followShown(ID)
  page.runTimers()
  expect(views.isShown(ID)).toBe(false)
  expect(released()).toBe(1)
})

test('the release of a window that is gone does not reach the next one with its id', () => {
  const { h, transfers, clients, term, pictures, add } = setup()
  add('terminal-2')
  h.engine.run([{ kind: Command.ToggleState, id: 'terminal-2', state: WindowStateKey.Maximized }])
  h.engine.frame.flush()
  transfers.followShown(ID)
  clients.set(ID, { ...term })
  expect(h.doc.defaultView.runTimers()).toBe(1)
  expect(pictures).not.toContain('released')
})

test('losing a destination before the switch leaves the old input and registration intact', async () => {
  const { h, term, side, close, moves, choose, events } = setup()
  const original = term.mount
  choose(side)
  close()
  expect(moves[0]!.signal.aborted).toBe(true)
  moves[0]!.done.reject(new Error('cancelled'))
  await settle()
  expect(h.views.mountOf(ID)).toBe(original)
  expect(original.isConnected).toBe(true)
  expect(events).not.toContain('retire')
  expect(moves[0]!.next.isConnected).toBe(false)
  choose(side)
  expect(moves).toHaveLength(1)
})

test('a committed winner lost before the caller wakes returns through a single main placeholder', async () => {
  const { h, term, side, close, moves, choose, finish } = setup()
  choose(side)
  moves[0]!.done.resolve()
  close()
  await settle()
  expect(h.engine.layoutOf(SIDE)).toBeUndefined()
  expect(term.placeholder).toBeDefined()
  expect(h.views.mountOf(ID)).toBe(term.placeholder)
  expect(moves).toHaveLength(2)
  await finish()
  expect(term.placeholder).toBeUndefined()
  expect(h.views.mountOf(ID)).toBe(moves[1]!.next)
  expect(term.mount.isConnected).toBe(true)
})

test.each([true, false])(
  'closing the source on a committed return moves once (discovered on final read %s)',
  async (onRead) => {
    const { h, main, side, close, moves, choose, finish, term } = setup()
    choose(side)
    await finish()
    choose(main)
    if (onRead) {
      side.current = () => {
        close()
        return false
      }
    } else {
      moves[1]!.done.resolve()
      close()
    }
    await finish()
    expect(h.engine.get(ID)?.output).toBe(MAIN_OUTPUT)
    expect(h.engine.layoutOf(SIDE)).toBeUndefined()
    expect(h.views.mountOf(ID)).toBe(moves[1]!.next)
    expect(term.mount.inert).toBe(false)
    expect(moves).toHaveLength(2)
  },
)

test('loss during final painting does not wait for the departed clock or expose its late frame', async () => {
  const { h, side, close, moves, drawings, choose, finish, events } = setup()
  choose(side)
  moves[0]!.done.resolve()
  await settle()
  expect(drawings).toHaveLength(1)
  close()
  await settle()
  expect(moves).toHaveLength(2)
  await finish()
  drawings[0]!.resolve()
  await settle()
  expect(events.filter((kind) => kind === 'revealed')).toHaveLength(1)
  expect(h.views.mountOf(ID)).toBe(moves[1]!.next)
  expect(h.engine.focusedId).toBe(ID)
})

test('a live but unusable winner and failed first return keep retry on the original execution', async () => {
  const { h, side, moves, drawings, choose, finish, term, events } = setup()
  choose(side)
  moves[0]!.done.resolve()
  await settle()
  drawings[0]!.reject(new Error('drawing failed after native resize'))
  await settle()
  moves[1]!.done.reject(new Error('recovery unavailable'))
  await settle()
  const retry = term.mount.querySelector('button')!
  expect(retry.textContent).toBe('Retry')
  expect(h.engine.get(ID)?.output).toBe(MAIN_OUTPUT)
  expect(side.current()).toBe(true)
  expect(events).not.toContain('revealed')
  retry.onclick!(new FakeEvent('click') as unknown as PointerEvent)
  await finish()
  expect(h.views.mountOf(ID)).toBe(moves[2]!.next)
  expect(events.slice(-2)).toEqual(['revealed', 'focus'])
})

test.each([
  { route: 'main to child', fromChild: false, switched: true },
  { route: 'child to child before switch', fromChild: true, switched: false },
  { route: 'child to child after switch', fromChild: true, switched: true },
])(
  'a newer editor in the opener keeps focus during a move from $route',
  async ({ fromChild, switched }) => {
    const { h, side, attach, choose, moves, events, finish, term } = setup()
    const target = fromChild ? attach(THIRD).side : side
    const raises: string[] = []
    Object.assign(target.stage.ownerDocument.defaultView!, { focus: () => raises.push(target.id) })
    const editor = h.doc.createElement('input')
    h.doc.body.append(editor)
    if (fromChild) {
      choose(side)
      await finish()
      events.length = 0
    }
    const source = term.mount
    choose(target)
    const pending = moves.at(-1)!
    editor.focus()
    editor.dispatchEvent(new FakeEvent('focusin'))
    editor.dispatchEvent(new FakeEvent('keydown', { code: 'KeyX', key: 'x' }))
    expect(pending.signal.aborted).toBe(true)
    if (switched) await finish()
    else {
      pending.done.reject(pending.signal.reason)
      await settle()
    }
    expect(events).toEqual(switched ? ['covered', 'revealed'] : [])
    expect(raises).toEqual([])
    expect(h.doc.activeElement).toBe(editor)
    expect(h.views.mountOf(ID)).toBe(switched ? pending.next : source)
    expect(term.mount.inert).toBe(false)
  },
)

test('a late completion cannot replace a new client using the old id', async () => {
  const { h, side, clients, moves, choose, term, add } = setup()
  choose(side)
  clients.delete(ID)
  h.engine.run([{ kind: Command.RemoveWindow, id: ID }])
  h.views.unregisterMount(ID, term.mount)
  const successor = add(ID)
  moves[0]!.done.resolve()
  await settle()
  expect(moves[0]!.next.isConnected).toBe(false)
  expect(h.views.mountOf(ID)).toBe(successor.term.mount)
  expect(h.engine.get(ID)?.output).toBe(MAIN_OUTPUT)
})

test('loss during effects rehomes clients together, retaining recency even when the back one finishes first', async () => {
  const { h, side, close, choose, finish, add, term } = setup()
  choose(side)
  await finish()
  const second = add('terminal-2')
  second.choose(side)
  await second.finish()
  const before = h.engine.frame.get().outputs.get(SIDE)!.recentIds
  const previous = h.onEffect
  h.onEffect = (effect) => {
    previous?.(effect)
    if (effect === 'focusRefreshed') close()
  }
  h.engine.run([{ kind: Command.Focus, id: second.term.id }])
  await settle()
  expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.recentIds).toEqual(before)
  expect(term.placeholder?.isConnected).toBe(true)
  expect(second.term.placeholder?.isConnected).toBe(true)
  await finish()
  expect(second.term.placeholder?.isConnected).toBe(true)
  await second.finish()
  expect(h.engine.focusedId).toBe(second.term.id)
  expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.recentIds).toEqual(before)
})

test('a stale drop cannot move a client after its geometry changes', async () => {
  const { h, side, transfers, term, moves, finish } = setup()
  let valid = false
  const drop = {
    source: MAIN_OUTPUT,
    destination: SIDE,
    windowId: ID,
    mount: term.mount,
    corner: { x: 31, y: 60 },
    valid: () => valid,
  }
  transfers.drop(drop)
  expect(moves).toHaveLength(0)
  valid = true
  transfers.drop(drop)
  valid = false
  moves[0]!.done.resolve()
  await settle()
  expect(term.placeholder?.isConnected).toBe(true)
  await finish()
  expect(h.engine.get(ID)?.output).toBe(MAIN_OUTPUT)
  expect(side.stage.contains(term.mount)).toBe(false)
})

test('returning to a window with an active textarea restores local focus but leaves editors alone', async () => {
  const h = createViews()
  const main: DesktopOutput = {
    id: MAIN_OUTPUT,
    name: 'Main desktop',
    stage: element(h.root),
    lifetime: h.abort.signal,
    current: () => !h.abort.signal.aborted,
  }
  const { mount: firstMount } = h.mount(addTerminal(ID))
  const otherId = 'terminal-2'
  h.engine.run([
    {
      kind: Command.AttachOutput,
      id: SIDE,
      viewport: h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.viewport,
    },
  ])
  h.mount(addTerminal(otherId, { output: SIDE }))
  const signal = new AbortController()
  followDesktopFocus(main, signal.signal, h.engine, h.views)
  const input = h.doc.createElement('textarea')
  firstMount.append(input)
  const outside = h.doc.createElement('input')
  h.doc.body.append(outside)
  const activate = () => h.doc.defaultView.dispatchEvent(new FakeEvent('focus'))
  outside.focus()
  activate()
  expect(h.engine.focusedId).toBe(otherId)
  input.focus()
  activate()
  expect(h.engine.focusedId).toBe(ID)
  signal.abort()
  h.engine.run([{ kind: Command.Focus, id: otherId }])
  activate()
  expect(h.engine.focusedId).toBe(otherId)
})

test('a hidden opener retains the terminal and resumes preparation once it can draw', async () => {
  const { h, side, choose, close, moves, finish, term } = setup()
  choose(side)
  await finish()
  Object.assign(h.doc, { hidden: true })
  close()
  await settle()
  expect(term.placeholder?.isConnected).toBe(true)
  expect(moves).toHaveLength(1)
  Object.assign(h.doc, { hidden: false })
  h.doc.body.dispatchEvent(new FakeEvent('visibilitychange'))
  await settle()
  expect(moves).toHaveLength(2)
  await finish()
  expect(term.placeholder).toBeUndefined()
  expect(h.views.mountOf(ID)).toBe(moves[1]!.next)
})

test('a withdrawn grant cannot raise the destination when the final drawing settles', async () => {
  const admitted = new Set<string>()
  const { moves, choose, side, events, drawings, transfers, term } = setup((id) => admitted.has(id))
  const raises: string[] = []
  Object.assign(side.stage.ownerDocument.defaultView!, { focus: () => raises.push(side.id) })
  choose(side)
  expect(moves).toHaveLength(0)
  admitted.add(ID)
  choose(side)
  moves[0]!.done.resolve()
  await settle()
  expect(events).toEqual(['covered'])
  admitted.clear()
  drawings[0]!.resolve()
  await settle()
  expect(events).not.toContain('focus')
  expect(raises).toBeEmpty()
  expect(transfers.available(ID, term.mount)).toBe(false)
})
