import { expect, test } from 'bun:test'
import { DesktopClock } from '../../../src/ui/shell/frame-clock'
import { DesktopOutputs, type DesktopAttachment } from '../../../src/ui/shell/outputs'
import { TerminalTransfers } from '../../../src/ui/terminal-transfer'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { createClockPage } from '../compositor/multi-output-helpers'
import { addTerminal, createViews, fakeFooter } from '../wm/harness'
import { createSecondaryDesktop, stubDesktopWindowApis } from './desktop-test-helpers'

function expectIndependent(
  subscribe: (listener: () => void, signal: AbortSignal) => void,
  emit: () => void,
) {
  const first = new AbortController()
  const second = new AbortController()
  let calls = 0
  const refresh = () => calls++
  subscribe(refresh, first.signal)
  subscribe(refresh, second.signal)
  const count = () => {
    calls = 0
    emit()
    return calls
  }
  const both = count()
  first.abort()
  const remaining = count()
  second.abort()
  expect([both, remaining, count()]).toEqual([2, 1, 0])
}

function desktop() {
  const h = createViews()
  stubDesktopWindowApis(h.doc)
  const outputs = new DesktopOutputs(h.root as unknown as HTMLElement, h.abort.signal)
  const parts = { ...defaultWindowParts, footer: fakeFooter(h) }
  const children: ReturnType<typeof createSecondaryDesktop>[] = []
  return {
    h,
    outputs,
    transfers() {
      const { engine, views } = h
      return new TerminalTransfers({ engine, views, outputs }, new Map(), () => true)
    },
    attach(side = createSecondaryDesktop(h.doc)) {
      children.push(side)
      return outputs.attach(side.child, h.engine, h.views, parts)
    },
    [Symbol.dispose]() {
      h.abort.abort()
      for (const child of children) child.close()
    },
  }
}

test('visibility registrations share one document observer until the last abort', () => {
  const main = createClockPage()
  const clock = new DesktopClock(main.doc)
  expectIndependent(
    (listener, signal) => clock.subscribeVisibility(listener, signal),
    () => main.visibility(!clock.isHidden),
  )
  expect(main.observers()).toBe(0)
})

test('visibility skips a listener aborted earlier in the same notification', () => {
  const main = createClockPage()
  const clock = new DesktopClock(main.doc)
  const first = new AbortController()
  const next = new AbortController()
  const history: boolean[] = []
  clock.subscribeVisibility(() => next.abort(), first.signal)
  clock.subscribeVisibility((hidden) => history.push(hidden), next.signal)
  main.visibility(true)
  first.abort()
  expect(history).toEqual([])
})

test('desktop observations have independent lifetimes', () => {
  using env = desktop()
  expectIndependent(
    (listener, signal) => env.outputs.observeDesktops(listener, signal),
    () => env.attach(),
  )
})

test('resize registrations on an existing desktop have independent lifetimes', () => {
  using env = desktop()
  const side = env.attach()
  const attached: DesktopAttachment[] = []
  env.outputs.observeDesktops((desktop) => attached.push(desktop), env.h.abort.signal)
  expectIndependent((listener, signal) => attached[0]!.onResize(listener, signal), side.fit)
})

test('terminal transfer subscriptions have independent lifetimes', () => {
  using env = desktop()
  const transfers = env.transfers()
  expectIndependent(
    (listener, signal) => transfers.subscribe(listener, signal),
    () => transfers.changed(),
  )
})

test('registering the same callback during a transfer takes effect on the next change', () => {
  using env = desktop()
  const transfers = env.transfers()
  const next = new AbortController()
  let calls = 0
  const refresh = () => {
    calls++
    if (calls === 1) transfers.subscribe(refresh, next.signal)
  }
  transfers.subscribe(refresh, env.h.abort.signal)
  transfers.changed()
  expect(calls).toBe(1)
  transfers.changed()
  next.abort()
  expect(calls).toBe(3)
})

test('an already aborted terminal transfer subscription stays silent', () => {
  using env = desktop()
  const transfers = env.transfers()
  let calls = 0
  transfers.subscribe(() => calls++, AbortSignal.abort())
  transfers.changed()
  expect(calls).toBe(0)
})

test('mount change registrations have independent lifetimes', () => {
  using env = desktop()
  const { views, doc } = env.h
  let id = 0
  expectIndependent(
    (listener, signal) => views.onMountChange(listener, signal),
    () => views.registerMount(String(++id), doc.createElement('div') as unknown as HTMLElement),
  )
})

test('terminal availability registrations have independent lifetimes', () => {
  using env = desktop()
  const { views } = env.h
  expectIndependent(
    (listener, signal) => views.onNewTerminalAvailabilityChange(listener, signal),
    () => views.setNewTerminalAvailable(!views.newTerminalAvailable),
  )
})

test('shown change registrations have independent lifetimes', () => {
  using env = desktop()
  const side = createSecondaryDesktop(env.h.doc)
  let changed: () => void
  class Observer {
    constructor(private readonly notify: (records: { target: Node }[]) => void) {}
    observe(target: Node) {
      changed = () => this.notify([{ target }])
    }
    disconnect() {}
  }
  Object.assign(side.doc.defaultView, { MutationObserver: Observer })
  const { output } = env.attach(side)
  const { views, engine } = env.h
  const command = addTerminal('term', { output: output.id })
  views.registerMount(command.id, side.child.stage.ownerDocument.createElement('div'))
  engine.run([command])
  engine.frame.flush()
  expectIndependent(
    (listener, signal) => views.onShownChange(listener, signal),
    () => changed(),
  )
})
