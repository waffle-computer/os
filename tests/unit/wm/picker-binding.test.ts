import { expect, test } from 'bun:test'
import * as wm from '../../../src/wm'
import { defaultPicker, defaultWindowParts } from '../../../src/wm/defaults'
import { fakeFooter, type ViewHarness } from './harness'
import { expectApp, find, phone, settle } from './phone-harness'

function bind(h: ViewHarness, owner: AbortController, picker: wm.PickerParts = defaultPicker) {
  h.output.present({ ...defaultWindowParts, picker, footer: fakeFooter(h) }, owner.signal)
}

test('the browser entry leaves the stock picker with the other defaults', () => {
  expect('defaultPicker' in wm).toBe(false)
  expect(defaultWindowParts.picker).toBe(defaultPicker)
})

test('a failed picker mount retires its partial parts before the next presentation', () => {
  const h = phone('one', 'two')
  h.presentation.abort()
  const signals: AbortSignal[] = []
  let disposed = 0
  const picker: wm.PickerParts = {
    ...defaultPicker,
    card({ signal }) {
      signals.push(signal)
      if (signals.length === 2) throw new Error('card failed')
      return {
        update() {},
        dispose() {
          disposed++
        },
      }
    },
  }
  expect(() => bind(h, new AbortController(), picker)).toThrow('card failed')
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
  expect(disposed).toBe(1)
  bind(h, h.abort)
  expectApp(h, 'two')
  h.views.toggleOverview()
  expect(find(h, 'wos-card-new').textContent).toBe('+ Term')
  h.abort.abort()
})

test('a card update can replace the picker without another old update or focus change', () => {
  const h = phone('one', 'two')
  h.presentation.abort()
  const owner = new AbortController()
  let replace = false
  const updated: string[] = []
  const disposed: string[] = []
  bind(h, owner, {
    ...defaultPicker,
    card({ signal }) {
      let id = ''
      return {
        update(window) {
          id = window.id
          if (!replace) return
          updated.push(id)
          owner.abort()
          bind(h, h.abort)
          h.views.toggleOverview()
        },
        dispose() {
          expect(signal.aborted).toBe(true)
          disposed.push(id)
        },
      }
    },
  })
  h.views.toggleOverview()
  replace = true
  h.engine.run([{ kind: wm.WmCommandKind.UpdateWindow, id: 'one', title: 'Revised' }])
  h.engine.frame.flush()
  settle(h)
  expect(updated).toHaveLength(1)
  expect(disposed.toSorted()).toEqual(['one', 'two'])
  expect(h.doc.activeElement?.dataset.cardId).toBe('two')
  expect(h.footer.covered).toBe(true)
  h.abort.abort()
})

test('a chooser retiring during activation cannot launch or dismiss a replacement', () => {
  const h = phone('one')
  h.presentation.abort()
  const owner = new AbortController()
  bind(h, owner, {
    ...defaultPicker,
    action: {
      ...defaultPicker.action,
      activate(actions) {
        owner.abort()
        bind(h, h.abort)
        h.views.toggleOverview()
        actions.newTerminal()
      },
    },
  })
  h.views.toggleOverview()
  const old = find(h, 'wos-card-new')
  old.click()
  old.click()
  expect(h.newTerminals).toBe(0)
  expect(h.doc.activeElement?.dataset.cardId).toBe('one')
  find(h, 'wos-card-new').click()
  expect(h.newTerminals).toBe(1)
  expectApp(h, 'one')
  h.abort.abort()
})
