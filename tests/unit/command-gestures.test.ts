import { expect, test } from 'bun:test'
import { DesktopCommands } from '../../src/commands/desktop'
import { Workspaces } from '../../src/desktop/actions'
import {
  ArrangeAction,
  DestinationKind,
  LayoutMode,
  Region,
  WmCommandKind as Op,
  type WmCommand,
} from '../../src/wm'
import { FakeEvent } from './wm/fake-dom'
import { addTerminal, addWayland, createViews, rectOf, type ViewHarness } from './wm/harness'
import { card, overviewOpen, phone } from './wm/phone-harness'

function record(h: ViewHarness, signal = h.abort.signal) {
  const batches: (readonly WmCommand[])[] = []
  h.views.bindUserCommands((batch) => {
    batches.push(batch)
    h.engine.run(batch)
  }, signal)
  return batches
}

function mouse(type: string, clientX: number) {
  const buttons = type === 'pointerup' ? 0 : 1
  return new FakeEvent(type, { pointerType: 'mouse', clientX, clientY: 350, buttons })
}

test('keys and palette follow the current owner even when the presentation survives it', () => {
  const h = createViews({ layout: LayoutMode.Floating })
  const owner = new AbortController()
  h.mount(addTerminal('one'))
  h.mount(addTerminal('two'))
  const doc = h.doc as unknown as Document
  const first = record(h, owner.signal)
  expect(() => record(h)).toThrow()
  h.doc.body.dispatchEvent(new FakeEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyH' }))
  expect(first).toEqual([[{ kind: Op.FocusAdjacent, delta: -1 }]])
  expect(h.engine.focusedId).toBe('one')
  owner.abort()
  expect(() => record(h, owner.signal)).toThrow()
  const second = record(h)
  expect(h.views.executeCommand(doc, ArrangeAction.LeftHalf, 'two')).toBe(false)
  expect(h.views.executeCommand(doc, ArrangeAction.LeftHalf, 'one')).toBe(true)
  expect(first).toHaveLength(1)
  expect(second).toEqual([
    [{ kind: Op.Place, id: 'one', to: { kind: DestinationKind.Region, region: Region.LeftHalf } }],
  ])
  expect(h.log.reports).toHaveLength(1)
  h.abort.abort()
})

test('a replacement can decline commands before the old owner finishes teardown', () => {
  const h = createViews({ layout: LayoutMode.Floating })
  h.mount(addTerminal('one'))
  const owner = new AbortController()
  const declined: (readonly WmCommand[])[] = []
  owner.signal.addEventListener('abort', () => {
    h.views.bindUserCommands((batch) => declined.push(batch), h.abort.signal)
  })
  const first = record(h, owner.signal)
  owner.abort()
  h.views.executeCommand(h.doc as unknown as Document, ArrangeAction.LeftHalf, 'one')
  expect(first).toBeEmpty()
  expect(declined).toHaveLength(1)
  expect(h.log.reports).toBeEmpty()
  h.abort.abort()
})

test('stopping automation still permits a person to focus and place a window', () => {
  const h = createViews({ layout: LayoutMode.Floating })
  const commands = new DesktopCommands(h, h.abort.signal, () => undefined)
  h.mount(addTerminal('one'))
  h.mount(addTerminal('two'))
  commands.automation.stop()
  h.part('one', 'wos-win-bar').dispatchEvent(mouse('pointerdown', 400))
  expect(h.engine.focusedId).toBe('one')
  h.views.executeCommand(h.doc as unknown as Document, ArrangeAction.LeftHalf, 'one')
  expect(h.log.reports).toMatchObject([{ command: { id: 'one', to: { region: Region.LeftHalf } } }])
  h.abort.abort()
})

test('a floating drag sends the press and the final destination, never intermediate samples', () => {
  const h = createViews({ layout: LayoutMode.Floating })
  h.mount(addWayland('win', { width: 400, height: 300 }))
  const start = rectOf(h, 'win')!
  const sent = record(h)
  const title = h.part('win', 'wos-win-bar')
  title.dispatchEvent(mouse('pointerdown', 500))
  for (const x of [520, 540, 560]) {
    h.doc.body.dispatchEvent(mouse('pointermove', x))
    h.clock.tick()
  }
  expect(h.held).toBe('win')
  expect(sent).toEqual([[{ kind: Op.Focus, id: 'win' }]])
  title.dispatchEvent(mouse('pointerup', 580))
  const to = { kind: DestinationKind.Position, x: start.x + 80, y: start.y }
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual([{ kind: Op.Place, id: 'win', to }])
  expect(rectOf(h, 'win')).toEqual({ ...start, x: to.x })
  h.abort.abort()
})

test('reentrant resize keeps its focus and grip together while the WM owns the deltas', () => {
  const h = createViews({ layout: LayoutMode.Floating })
  h.mount(addTerminal('one'))
  h.mount(addWayland('two', { width: 400, height: 300 }))
  const edge = h.part('two', 'wos-resize-se')
  const sent = record(h)
  h.engine.frame.subscribe(() => {
    if (h.engine.focusedId === 'one') edge.dispatchEvent(mouse('pointerdown', 500))
  }, h.abort.signal)
  h.part('one', 'wos-win-bar').dispatchEvent(mouse('pointerdown', 400))
  expect(h.engine.interacting).toBe(true)
  edge.dispatchEvent(mouse('pointermove', 530))
  h.clock.tick()
  edge.dispatchEvent(mouse('pointerup', 550))
  expect(sent.map((batch) => batch.map(({ kind }) => kind))).toEqual([
    [Op.Focus],
    [Op.Focus, Op.BeginResize],
  ])
  expect(h.engine.interacting).toBe(false)
  expect(h.log.configures.at(-1)).toMatchObject({ id: 'two', width: 450 })
  h.abort.abort()
})

test('picking a phone card dismisses the overview in the same batch as focus', () => {
  const h = phone('one', 'two')
  h.views.toggleOverview()
  const sent = record(h)
  card(h, 'one').click()
  expect(sent).toMatchObject([
    [{ kind: Op.Focus, id: 'one', keepLayers: true }, { kind: Op.DismissLayer }],
  ])
  expect(h.engine.focusedId).toBe('one')
  expect(overviewOpen(h)).toBe(false)
  h.abort.abort()
})

test('a task selects its workspace with focus and cannot act after remount', () => {
  const h = createViews()
  const { views, engine, abort } = h
  const spaces = new Workspaces({ engine, views, setLayout() {} }, abort.signal)
  const { mount } = h.mount(addTerminal('one'))
  const first = spaces.current().activeWorkspaceId
  const target = spaces.capture('one')
  spaces.add()
  const sent = record(h)
  spaces.focus(target)
  expect(sent).toMatchObject([
    [
      { kind: Op.SelectWorkspace, workspaceId: first },
      { kind: Op.Focus, id: 'one' },
    ],
  ])
  expect(engine.focusedId).toBe('one')
  const element = mount as unknown as HTMLElement
  views.unregisterMount('one', element)
  views.registerMount('one', element)
  expect(views.refreshMount('one', element)).toBe(true)
  expect(spaces.capture('one').current()).toBe(true)
  spaces.focus(target)
  expect(sent).toHaveLength(1)
  abort.abort()
})
