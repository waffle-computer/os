import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DEFAULT_WORKSPACE,
  LayoutMode,
  MAIN_OUTPUT,
  ShellMode,
  WindowStateFlag,
  WmCommandKind,
  type WmFrame,
} from '../../../src/wm'
import type { FakeElement } from './fake-dom'
import {
  addTerminal,
  addWayland,
  clearLog,
  createEngine,
  createViews,
  rectOf,
  type ViewHarness,
} from './harness'

const CONTROL = addWayland(
  'control',
  { width: 64, height: 64 },
  { focus: true, restoreKey: 'control' },
)
const MARKER = addWayland(
  'marker',
  { width: 60, height: 60 },
  { focus: false, restoreKey: 'marker' },
)

function parked(h: ViewHarness) {
  const host = h.doc.createElement('div')
  host.hidden = true
  h.doc.body.append(host)
  return host as unknown as HTMLElement
}

/** The fake DOM has no layout. Supply the stock flex body's bounds as read in the browser. */
function clientRect(frame: FakeElement) {
  const title = Number.parseFloat(frame.style.getPropertyValue('--wos-title-height'))
  const [left, y] = frame.style.translate!.split(' ').map(Number.parseFloat)
  return {
    left: left!,
    top: y! + title,
    width: Number.parseFloat(frame.style.width!),
    height: Number.parseFloat(frame.style.height!) - title,
  }
}

function desktop() {
  const h = createViews()
  Object.assign(h.doc.defaultView, { document: h.doc, prefersReducedMotion: false })
  const layer = h.root.children[0]!
  const insert = layer.insertBefore.bind(layer)
  layer.getBoundingClientRect = () => ({ left: 0, top: 0, ...DEFAULT_VIEWPORT })
  layer.insertBefore = (frame, ref) => {
    insert(frame, ref)
    const body = frame.findFirst((node) => node.className === 'wos-win-body')
    if (body) body.getBoundingClientRect = () => clientRect(frame)
  }
  const frames: WmFrame[] = []
  h.engine.frame.subscribe((frame) => frames.push(frame), h.abort.signal)
  return { h, frames, layer }
}

describe('stationary cold Wayland admission', () => {
  test('abandoning a solved command preserves the live state, cascade, history and epoch', () => {
    const a = createEngine()
    const b = createEngine()
    for (const h of [a, b]) {
      h.engine.run([
        addTerminal('terminal', { restoreKey: 'term' }),
        { kind: WmCommandKind.AttachOutput, id: 'other', viewport: DEFAULT_VIEWPORT },
      ])
      h.engine.frame.flush()
      clearLog(h.log)
    }
    const before = a.engine.frame.get()
    const snapshot = a.engine.serialize()
    const terminal = a.engine.get('terminal')
    const prepared = a.engine.prepareCold(CONTROL)!
    expect(prepared.frame.focusedId).toBe(CONTROL.id)
    expect(a.engine.frame.get()).toBe(before)
    expect(a.engine.get(CONTROL.id)).toBeUndefined()
    expect(a.engine.focusedId).toBe('terminal')
    expect(a.engine.serialize()).toEqual(snapshot)
    expect(a.engine.get('terminal')).toBe(terminal)
    expect(a.log.order).toEqual([])
    expect(a.clock.pending).toBe(0)
    for (const h of [a, b])
      h.engine.run([addWayland('next', { width: 400, height: 350 }, { restoreKey: 'next' })])
    expect(prepared.current()).toBe(false)
    expect(a.engine.frame.get()).toEqual(b.engine.frame.get())
    expect(a.engine.serialize()).toEqual(b.engine.serialize())
    expect(a.serials).toEqual(b.serials)
  })

  test('a staged admission touches only its selected workspace and expires when that changes', () => {
    const { engine } = createEngine()
    const create = { kind: WmCommandKind.CreateWorkspace, output: MAIN_OUTPUT, workspaceId: 'next' }
    const select = {
      kind: WmCommandKind.SelectWorkspace,
      output: MAIN_OUTPUT,
      workspaceId: DEFAULT_WORKSPACE,
    }
    engine.run([addTerminal('hidden', { restoreKey: 'hidden' }), create])
    engine.frame.flush()
    const hidden = engine.frame.get().windows.get('hidden')
    const snapshot = engine.serialize()
    const stale = engine.prepareCold(CONTROL)!
    expect(engine.serialize()).toEqual(snapshot)
    expect(stale.frame.windows.get('hidden')).toBe(hidden)
    engine.run([select])
    engine.frame.flush()
    expect(stale.current()).toBe(false)
    expect(engine.focusedId).toBe('hidden')
    const fresh = engine.prepareCold(CONTROL)!
    fresh.commit()
    const output = engine.frame.get().outputs.get(MAIN_OUTPUT)!
    expect(output.workspaces).toEqual([
      { id: DEFAULT_WORKSPACE, windowIds: ['hidden', CONTROL.id] },
      { id: 'next', windowIds: [] },
    ])
  })

  test('a failed placement or missing installed callback restores the parked mount', async () => {
    const { h, layer, frames } = desktop()
    const mount = parked(h)
    const before = h.engine.frame.get()
    const applied = h.layoutApplied
    const insert = layer.insertBefore
    layer.insertBefore = (frame, ref) => {
      insert(frame, ref)
      expect(frame.inert).toBe(true)
      throw new Error('Injected after placement')
    }
    expect(() => h.views.reserveCold(CONTROL, mount)).toThrow('Injected after placement')
    expect(mount.parentElement).toBe(h.doc.body as unknown as HTMLElement)
    layer.insertBefore = insert
    const pending = h.views.reserveCold(CONTROL, mount)!
    expect(pending.current()).toBe(true)
    expect(h.frameOf(CONTROL.id).isInvisible).toBe(true)
    expect(h.views.mountOf(CONTROL.id)).toBeUndefined()
    await Promise.resolve()
    expect(pending.current()).toBe(false)
    expect(mount.parentElement).toBe(h.doc.body as unknown as HTMLElement)
    expect(h.frameOf(CONTROL.id)).toBeNull()
    expect(h.engine.frame.get()).toBe(before)
    expect(h.engine.focusedId).toBeNull()
    expect(h.layoutApplied).toBe(applied)
    expect(h.log.order).toEqual([])
    expect(frames).toEqual([])
    h.abort.abort()
  })

  test('admit once, keep both frames apart and never give marker focus', () => {
    const { h, frames } = desktop()
    const control = parked(h)
    const proposal = h.views.reserveCold(CONTROL, control)!
    expect(h.views.reserveCold(CONTROL, control)).toBeNull()
    expect(h.log.order).toEqual([])
    expect(frames).toEqual([])
    control.hidden = false
    proposal.commit()
    proposal.commit()
    expect(h.log.order).toEqual(['configure', 'focusChanged'])
    expect(h.log.configures[0]).toMatchObject({
      id: CONTROL.id,
      width: 64,
      height: 64,
      states: [WindowStateFlag.Activated],
    })
    expect(h.views.mountOf(CONTROL.id)).toBe(control)
    expect(h.frameOf(CONTROL.id).inert).toBe(false)
    expect(h.frameOf(CONTROL.id).animations).toEqual([])
    expect(proposal.current()).toBe(true)
    expect(frames).toHaveLength(1)
    const before = h.engine.frame.get()
    const original = h.frameOf(CONTROL.id)
    const snapshot = h.engine.serialize()
    control.focus()
    clearLog(h.log)
    const marker = parked(h)
    const declined = h.views.reserveCold(MARKER, marker)!
    expect(declined.current()).toBe(true)
    declined.discard()
    expect(declined.current()).toBe(false)
    expect(h.engine.frame.get()).toBe(before)
    expect(h.engine.serialize()).toEqual(snapshot)
    expect(h.frameOf(CONTROL.id)).toBe(original)
    expect(proposal.current()).toBe(true)
    expect(h.views.placeOf(MARKER.id)).toBeNull()
    expect(h.log.order).toEqual([])
    expect(frames).toHaveLength(1)
    const admitted = h.views.reserveCold(MARKER, marker)!
    declined.discard()
    marker.hidden = false
    admitted.commit()
    expect(h.log.order).toEqual(['configure'])
    expect(h.serials.get(MARKER.id)! - h.serials.get(CONTROL.id)!).toBe(1)
    expect(h.log.configures[0]).toMatchObject({ id: MARKER.id, width: 60, height: 60, states: [] })
    expect(frames).toHaveLength(2)
    expect(h.engine.frame.get().persistEpoch).toBe(before.persistEpoch + 1)
    expect(h.engine.focusedId).toBe(CONTROL.id)
    expect(h.doc.activeElement).toBe(control as unknown as FakeElement)
    expect(h.engine.serialize().focusOrder).toEqual([CONTROL.id, MARKER.id])
    const first = rectOf(h, CONTROL.id)!
    const second = rectOf(h, MARKER.id)!
    expect(first.x + first.width).toBeLessThan(second.x)
    expect(admitted.current()).toBe(true)
    expect(proposal.current()).toBe(true)
    h.views.unregisterMount(MARKER.id, marker)
    h.views.registerMount(MARKER.id, marker)
    expect(admitted.current()).toBe(false)
    h.abort.abort()
  })

  test('losing the exact control registration invalidates the concealed marker', () => {
    const { h } = desktop()
    const control = parked(h)
    const first = h.views.reserveCold(CONTROL, control)!
    control.hidden = false
    first.commit()
    const before = h.engine.frame.get()
    clearLog(h.log)
    const pending = h.views.reserveCold(MARKER, parked(h))!
    expect(pending.current()).toBe(true)
    h.views.unregisterMount(CONTROL.id, control)
    h.views.registerMount(CONTROL.id, control)
    expect(first.current()).toBe(false)
    expect(pending.current()).toBe(false)
    pending.discard()
    expect(h.engine.frame.get()).toBe(before)
    expect(h.log.order).toEqual([])
    h.abort.abort()
  })

  test('decline pending restoration and saved tiling without consuming either', () => {
    const source = createEngine()
    source.engine.run([addTerminal('terminal', { restoreKey: 'term' })])
    const { engine } = createEngine()
    engine.run([{ kind: WmCommandKind.Restore, snapshot: source.engine.serialize() }])
    engine.frame.flush()
    expect(engine.prepareCold(CONTROL)).toBeNull()
    engine.run([addTerminal('other', { restoreKey: 'term' })])
    engine.frame.flush()
    expect(engine.prepareCold(CONTROL)).not.toBeNull()
    for (const layout of [LayoutMode.Tiling, LayoutMode.Floating])
      engine.run([{ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout }])
    engine.frame.flush()
    const before = engine.serialize()
    expect(before.outputs[0]!.workspaces[0]!.tiling).not.toBeNull()
    expect(engine.prepareCold(CONTROL)).toBeNull()
    expect(engine.serialize()).toEqual(before)
  })

  test('refuse stale geometry, focus, presentation, layout and pending effects', () => {
    const { h, layer } = desktop()
    const host = parked(h)
    const reserve = () => h.views.reserveCold(CONTROL, host)
    const stale = reserve()!
    const rect = layer.getBoundingClientRect
    layer.getBoundingClientRect = () => ({ ...rect(), left: 1 })
    expect(stale.current()).toBe(false)
    stale.discard()
    expect(reserve()).toBeNull()
    layer.getBoundingClientRect = rect
    const original = reserve()!
    h.doc.body.focus()
    expect(original.current()).toBe(false)
    original.discard()
    h.engine.run([{ kind: WmCommandKind.AttachOutput, id: 'other', viewport: DEFAULT_VIEWPORT }])
    expect(reserve()).toBeNull()
    h.engine.frame.flush()
    const last = reserve()!
    h.presentation.abort()
    expect(last.current()).toBe(false)
    last.discard()
    expect(h.log.order).toEqual([])
    expect(h.engine.windowCount).toBe(0)
    h.abort.abort()
    const { engine } = createEngine({ layout: LayoutMode.Scrolling })
    expect(engine.prepareCold(CONTROL)).toBeNull()
    engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating },
    ])
    engine.frame.flush()
    expect(engine.prepareCold(MARKER)).toBeNull()
    expect(engine.prepareCold({ ...CONTROL, output: 'other' })).toBeNull()
  })

  test('committing a prepared cold window preserves disabled console availability', () => {
    const { engine } = createEngine()
    const prepared = engine.prepareCold(CONTROL)!
    engine.run([{ kind: WmCommandKind.SetConsoleAvailable, available: false }])
    expect(prepared.current()).toBe(true)
    prepared.commit()
    engine.run([
      { kind: WmCommandKind.SetShell, shell: ShellMode.Console },
      { kind: WmCommandKind.FocusAdjacent, delta: 1 },
    ])
    engine.frame.flush()
    expect(engine.frame.get().consoleFocused).toBe(false)
    expect(engine.focusedId).toBe(CONTROL.id)
  })

  test('document visibility gates cold admission but not post-promotion ownership', () => {
    const { h } = desktop()
    const host = parked(h)
    h.doc.visibilityState = 'hidden'
    expect(h.views.reserveCold(CONTROL, host)).toBeNull()
    h.doc.visibilityState = 'visible'
    const admitted = h.views.reserveCold(CONTROL, host)!
    host.hidden = false
    expect(admitted.commit()).toBe(true)
    h.doc.visibilityState = 'hidden'
    expect(admitted.current()).toBe(true)
    expect(h.views.registered(CONTROL.id, host)).toBe(MAIN_OUTPUT)
    h.abort.abort()
  })
})
