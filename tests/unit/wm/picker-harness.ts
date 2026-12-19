import { expect } from 'bun:test'
import {
  CardLook,
  MAIN_OUTPUT,
  WmCommandKind,
  type CardLookValue,
  type PickerActions,
  type PickerParts,
  type WmCommand,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeEvent, type FakeElement } from './fake-dom'
import { addTerminal, createViews, fakeFooter, MOBILE_VIEWPORT } from './harness'
import { escape, settle, step } from './phone-harness'

interface Options extends Partial<Pick<PickerParts, 'motion' | 'gapPx'>> {
  readonly reduced?: boolean
  readonly look?: CardLookValue
  readonly width?: number
  readonly height?: number
  readonly ids?: readonly string[]
  readonly launch?: boolean
}

/** A replacement picker on the same output, using the public presentation and manual clock. */
export function picker({
  motion,
  gapPx = 12,
  reduced = false,
  look = CardLook.SideBySide,
  width = MOBILE_VIEWPORT.width,
  height = MOBILE_VIEWPORT.height,
  ids = ['one', 'two', 'three'],
  launch = false,
}: Options = {}) {
  const viewport = { ...MOBILE_VIEWPORT, width, height }
  const h = createViews({ viewport })
  const { engine, clock, doc, log, views } = h
  for (const id of ids) h.mount(addTerminal(id))
  h.presentation.abort()
  views.setCardLook(look)
  doc.defaultView.prefersReducedMotion = reduced
  h.openTerminal = () => h.mount(addTerminal('launched'))
  const abort = new AbortController()
  const buttons = new Map<string, HTMLButtonElement>()
  const updates: string[] = []
  const disposed: string[] = []
  const activated: PickerActions[] = []
  const sent: WmCommand[] = []
  const asElement = (el: FakeElement) => el as unknown as HTMLElement
  const fake = (el: HTMLElement) => el as unknown as FakeElement
  const dispatch = engine.run.bind(engine)
  engine.run = (commands) => {
    sent.push(...commands)
    dispatch(commands)
  }
  const run = (commands: readonly WmCommand[]) => {
    engine.run(commands)
    engine.frame.flush()
  }
  const action = doc.createElement('span')
  action.dataset.cardId = ids[0]!
  const parts: PickerParts = {
    gapPx,
    motion,
    card({ button, name, signal }) {
      const nested = doc.createElement('span')
      nested.dataset.action = 'new-terminal'
      button.append(asElement(nested))
      let key = ''
      return {
        update({ id, label }) {
          key = id
          buttons.set(id, button)
          name.textContent = label
          updates.push(label)
        },
        dispose() {
          expect(signal.aborted).toBe(true)
          disposed.push(key)
        },
      }
    },
    action: {
      label: 'Choose an app',
      mount({ button, signal }) {
        button.append(asElement(action))
        return {
          update: (label) => {
            action.textContent = label
          },
          dispose() {
            expect(signal.aborted).toBe(true)
            disposed.push('chooser')
          },
        }
      },
      activate(actions) {
        expect(engine.layers.length).toBe(1)
        activated.push(actions)
        if (launch) actions.newTerminal()
      },
    },
  }
  h.output.present({ ...defaultWindowParts, picker: parts, footer: fakeFooter(h) }, abort.signal)
  views.toggleOverview()

  function resize(width: number, height: number) {
    run([
      {
        kind: WmCommandKind.SetViewport,
        output: MAIN_OUTPUT,
        viewport: { ...viewport, width, height },
      },
    ])
  }
  function focus(button: FakeElement) {
    button.focus()
    button.dispatchEvent(new FakeEvent('focusin'))
  }
  return {
    engine,
    doc,
    log,
    clock,
    views,
    abort,
    run,
    step: () => step(h),
    settle: () => settle(h),
    escape: () => escape(h),
    resize,
    focus,
    action,
    updates,
    disposed,
    activated,
    sent,
    get launches() {
      return h.newTerminals
    },
    get applied() {
      return h.layoutApplied
    },
    card: (id: string) => fake(buttons.get(id)!),
    frame: h.frameOf,
  }
}
