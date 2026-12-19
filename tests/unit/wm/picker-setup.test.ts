import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  MAIN_OUTPUT,
  WmCommandKind as Cmd,
  type PickerParts,
  type PickerTarget,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { addTerminal, createViews, fakeFooter, MOBILE_VIEWPORT } from './harness'
import {
  batch,
  card,
  CARD_SCALE,
  expectApp,
  focusOrder,
  overviewOpen,
  visible,
} from './phone-harness'

const Failure = { Build: 'builder', Update: 'first update' } as const
type Failure = (typeof Failure)[keyof typeof Failure]

interface Attempt extends PickerTarget {
  returned: boolean
  disposals: number
}

function setup(failure: Failure, failAt: number) {
  const h = createViews()
  for (const id of ['one', 'two']) h.mount(addTerminal(id))
  h.presentation.abort()
  const attempts: Attempt[] = []
  const error = new Error('picker setup failed')
  function build({ button, signal }: PickerTarget) {
    const attempt = { button, signal, returned: false, disposals: 0 }
    attempts.push(attempt)
    const fail = attempts.length === failAt
    if (fail && failure === Failure.Build) throw error
    attempt.returned = true
    return {
      update(label: string) {
        if (fail && failure === Failure.Update) throw error
        button.textContent = label
      },
      dispose() {
        attempt.disposals++
      },
    }
  }
  const picker: PickerParts = {
    card(slots) {
      const view = build(slots)
      return { update: ({ label }) => view.update(label), dispose: view.dispose }
    },
    action: {
      label: 'Choose',
      mount: build,
      activate: (actions) => actions.newTerminal(),
    },
  }
  h.output.present({ ...defaultWindowParts, picker, footer: fakeFooter(h) }, h.abort.signal)
  const enter = () =>
    batch(h, { kind: Cmd.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT })
  const retry = (id: string) => {
    // Only the first window changes. The failed part still needs its initial update.
    batch(h, { kind: Cmd.UpdateWindow, id: 'one', title: 'New title' })
    if (!overviewOpen(h)) h.views.toggleOverview()
    expect(focusOrder(h)).toEqual(h.engine.windowIds.concat('+'))
    expect(card(h, id).textContent).toBe(id)
    expect(
      attempts.find(({ button }) => button.isConnected && button.textContent === 'Choose'),
    ).toBeDefined()
    card(h, id).click()
    expectApp(h, id)
    h.abort.abort()
    expectReleased(attempts)
  }
  return { h, enter, attempts, retry, error }
}

function expectReleased(attempts: readonly Attempt[]) {
  for (const { button, signal, returned, disposals } of attempts) {
    expect(signal.aborted).toBe(true)
    expect(button.isConnected).toBe(false)
    expect(disposals).toBe(returned ? 1 : 0)
  }
}

for (const failure of Object.values(Failure)) {
  for (const [name, position] of [
    ['action', 1],
    ['second card', 3],
  ] as const) {
    test(`phone entry rolls back a failed ${name} ${failure} and retries cleanly`, () => {
      const { h, enter, attempts, retry, error } = setup(failure, position)
      expect(enter).toThrow(error)
      expect(attempts).toHaveLength(position)
      expectReleased(attempts)
      expect(h.views.toggleOverview()).toBe(false)
      expect(h.footer.covered).toBe(false)
      retry('two')
    })
  }

  test(`a picker opening with a failed card ${failure} opens fully on retry`, () => {
    const { h, enter, attempts, error } = setup(failure, 4)
    enter()
    const mount = h.doc.createElement('div')
    h.views.registerMount('three', mount as unknown as HTMLElement)
    h.engine.run([addTerminal('three', { focus: false })])
    expect(() => h.views.toggleOverview()).toThrow(error)
    expectReleased(attempts.slice(3))
    batch(h, { kind: Cmd.UpdateWindow, id: 'one', title: 'Changed' })
    expect(overviewOpen(h)).toBe(true)
    expect(Number(card(h, 'two').style.scale)).toBeCloseTo(CARD_SCALE)
    expect(h.doc.activeElement).toBe(card(h, 'two'))
    expect(visible(h)).toContain('three')
    card(h, 'three').click()
    expectApp(h, 'three')
    h.abort.abort()
    expectReleased(attempts)
  })

  test(`a later addition rolls back the new cards after a failed ${failure}`, () => {
    const { h, enter, attempts, retry, error } = setup(failure, 5)
    enter()
    h.views.toggleOverview()
    const original = card(h, 'one')
    const before = attempts.length
    const add = (id: string) => addTerminal(id, { focus: false })
    expect(() => batch(h, add('three'), add('four'))).toThrow(error)
    const failed = attempts.slice(before)
    expect(failed).toHaveLength(2)
    expectReleased(failed)
    for (const { button } of failed) button.click()
    expect(overviewOpen(h)).toBe(true)
    expect(card(h, 'one')).toBe(original)
    expect(h.newTerminals).toBe(0)
    retry('four')
  })
}

test.each([false, true])(
  'action setup leaves the phone, reenter before it returns = %p',
  (nested) => {
    const h = createViews()
    h.mount(addTerminal('one'))
    h.presentation.abort()
    const enter = () =>
      batch(h, { kind: Cmd.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT })
    function leave() {
      batch(h, { kind: Cmd.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT })
      if (!nested) return
      enter()
      h.views.toggleOverview()
    }
    const actions: PickerTarget[] = []
    let disposals = 0
    let updates = 0
    let cards = 0
    const picker: PickerParts = {
      card(slots) {
        cards++
        return defaultWindowParts.picker.card(slots)
      },
      action: {
        ...defaultWindowParts.picker.action,
        mount(target) {
          actions.push(target)
          if (actions.length === 1) leave()
          return { update: () => updates++, dispose: () => disposals++ }
        },
      },
    }
    h.output.present({ ...defaultWindowParts, picker, footer: fakeFooter(h) }, h.abort.signal)
    enter()
    if (!nested) {
      expect({ disposals, updates, cards }).toEqual({ disposals: 1, updates: 0, cards: 0 })
      enter()
      h.views.toggleOverview()
    }
    expect(actions[0]!.signal.aborted).toBe(true)
    expect(actions[0]!.button.isConnected).toBe(false)
    expect(actions).toHaveLength(2)
    expect(actions[1]!.signal.aborted).toBe(false)
    expect({ disposals, updates, cards }).toEqual({ disposals: 1, updates: 1, cards: 1 })
    expect(h.doc.activeElement).toBe(card(h, 'one'))
    actions[0]!.button.click()
    expect(h.newTerminals).toBe(0)
    actions[1]!.button.click()
    expect(h.newTerminals).toBe(1)
    h.abort.abort()
    expect(disposals).toBe(2)
  },
)
