import { expect, test } from 'bun:test'
import {
  BannerCommand,
  ConfirmBar,
  ConfirmBusyError,
  summarizeHeldPaths,
  type BannerCommandValue,
  type BannerOptions,
  type ConfirmLayers,
} from '../../src/ui/confirm-bar'
import { DismissReason, LayerKind, WmCommandKind } from '../../src/wm'
import { FakeEvent, type FakeElement, type FakeEventInit } from './wm/fake-dom'
import { createViews } from './wm/harness'

/** A key press at `target`, routed like a browser's: the document's keyboard router first. */
function keyDown(target: FakeElement, key: string, init: FakeEventInit = {}): FakeEvent {
  const code = key.length === 1 ? `Key${key.toUpperCase()}` : key
  const event = new FakeEvent('keydown', { key, code, ...init })
  target.dispatchEvent(event)
  return event
}

/**
 * A confirm bar placed before the stage in `<main>`, as the shell builds it, on a window manager
 * whose layer stack owns `Escape` and whose keyboard router owns every key.
 */
function barBeforeStage() {
  const h = createViews()
  const main = h.doc.createElement('main')
  h.doc.body.append(main)
  main.append(h.root)
  let bar: ConfirmBar | null = null
  h.onEffect = (name) => {
    if (name === 'focusChanged' || name === 'focusRefreshed') h.engine.frame.flush()
    if (name !== 'layerDismissed') return
    bar?.handleLayerDismissed(h.log.dismissed.at(-1)!.layer.id)
  }
  const layers: ConfirmLayers = {
    open: (id) =>
      h.engine.run([
        {
          kind: WmCommandKind.OpenLayer,
          layer: {
            id,
            kind: LayerKind.Confirm,
            parentId: null,
            connectionGen: null,
            holdsFocus: false,
            dismissOnEscape: true,
            dismissOnOutside: false,
          },
        },
      ]),
    close: (id) =>
      h.engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }]),
  }
  const keys = h.views.keys(h.doc as unknown as Document)!
  bar = new ConfirmBar(
    main as unknown as HTMLElement,
    layers,
    keys,
    undefined,
    h.root as unknown as HTMLElement,
  )
  const barEl = main.children[0]!
  return { h, doc: h.doc, main, bar, barEl }
}

/** The error banner: retry on `retry`'s commands, erase by button only; runs land in `runs`. */
function errorBanner(runs: string[], retry: readonly BannerCommandValue[]): BannerOptions {
  return {
    id: 'error',
    title: 'The Waffle OS workspace is damaged.',
    takeFocus: true,
    actions: [
      { id: 'retry', label: 'Retry', commands: retry, onClick: () => runs.push('retry') },
      { id: 'erase', label: 'Erase workspace', danger: true, onClick: () => runs.push('erase') },
    ],
  }
}

/** The halted banner: Enter boots. */
function haltedBanner(runs: string[]): BannerOptions {
  return {
    id: 'halted',
    title: 'System halted.',
    takeFocus: true,
    actions: [
      {
        id: 'boot',
        label: 'Boot',
        commands: [BannerCommand.Accept],
        onClick: () => runs.push('boot'),
      },
    ],
  }
}

test('ConfirmBar serializes requests, ignores global keys, cancels on Escape/abort, and confirms on click', async () => {
  const { h, doc, bar, barEl } = barBeforeStage()
  expect(barEl.attributes.get('role')).toBe('alertdialog')
  expect(barEl.hidden).toBe(true)

  // 1. Open confirmation -> Enter MUST NOT confirm or intercept!
  const first = bar.request({
    id: 'reset',
    title: 'Delete everything?',
    confirmLabel: 'Reset home',
    danger: true,
  })
  expect(barEl.hidden).toBe(false)
  expect(barEl.dataset.confirmId).toBe('reset')

  const enter = keyDown(doc.body, 'Enter')
  expect(enter.defaultPrevented).toBe(false)
  expect(enter.propagationStopped).toBe(false)
  expect(barEl.dataset.confirmId).toBe('reset')

  // Concurrent confirmation rejects with ConfirmBusyError (EBUSY).
  await expect(
    bar.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Clean' }),
  ).rejects.toBeInstanceOf(ConfirmBusyError)

  // Escape reaches the request as a layer dismissal through the window manager.
  expect(h.engine.layers.map((layer) => layer.kind)).toEqual([LayerKind.Confirm])
  expect(keyDown(doc.body, 'Escape').defaultPrevented).toBe(true)
  expect(await first).toBe(false)
  expect(barEl.hidden).toBe(true)
  expect(h.engine.layers).toEqual([])

  // 2. AbortSignal dismisses immediately and resolves false.
  const ac = new AbortController()
  const second = bar.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Discard' }, ac.signal)
  expect(barEl.hidden).toBe(false)
  ac.abort()
  expect(await second).toBe(false)
  expect(barEl.hidden).toBe(true)
  expect(h.engine.layers).toEqual([])

  // 3. Explicit click on Confirm resolves true; Enter on a focused button is the button's own.
  const third = bar.request({ id: 'reset', title: 'Delete?', confirmLabel: 'Reset' })
  const actions = barEl.children[1]!
  const confirmBtn = actions.children.find((btn) => btn.dataset.action === 'confirm')!
  confirmBtn.focus()
  expect(keyDown(confirmBtn, 'Enter').defaultPrevented).toBe(false)
  expect(barEl.dataset.confirmId).toBe('reset')
  confirmBtn.click()
  expect(await third).toBe(true)
  expect(barEl.hidden).toBe(true)
  expect(h.engine.layers).toEqual([])

  // 4. summarizeHeldPaths bounds long lists cleanly.
  expect(summarizeHeldPaths(['/a', '/b'])).toBe('/a, /b')
  expect(summarizeHeldPaths(['/a', '/b', '/c', '/d', '/e'])).toBe('/a, /b, /c (+2 more)')

  bar.dispose()
})

test('a banner waits for the answer to a confirmation, and one that was up comes back', async () => {
  const { h, doc, bar, barEl } = barBeforeStage()
  const notice = (title: string): BannerOptions => ({ id: 'notice', title, actions: [] })
  const ask = () => bar.request({ id: 'reset', title: 'Delete?', confirmLabel: 'Reset' })
  const shown = () => (barEl.hidden ? null : barEl.children[0]!.children[0]!.textContent)

  const first = ask()
  bar.showBanner(notice('Terminal 2 could not open.'))
  expect(shown()).toBe('Delete?')
  expect(h.engine.layers).toHaveLength(1)
  keyDown(doc.body, 'Escape')
  expect(await first).toBe(false)
  expect(shown()).toBe('Terminal 2 could not open.')

  // The latest one counts, whether it came before the confirmation or during it.
  const second = ask()
  expect(shown()).toBe('Delete?')
  bar.showBanner(notice('Terminal 3 could not open.'))
  barEl.children[1]!.children.find((button) => button.dataset.action === 'confirm')!.click()
  expect(await second).toBe(true)
  expect(shown()).toBe('Terminal 3 could not open.')

  // What was dismissed in the meantime stays away, and so does everything when the session stops.
  const third = ask()
  bar.dismissBanner('notice')
  expect(shown()).toBe('Delete?')
  keyDown(doc.body, 'Escape')
  expect(await third).toBe(false)
  expect(shown()).toBeNull()
  const fourth = ask()
  bar.showBanner(notice('Terminal 4 could not open.'))
  bar.cancelAll()
  expect(await fourth).toBe(false)
  expect(shown()).toBeNull()
  bar.dispose()
})

test('a recovery banner that waited takes focus and its keys once it is shown', async () => {
  const { doc, bar, barEl } = barBeforeStage()
  const runs: string[] = []
  const answer = bar.request({ id: 'reset', title: 'Delete?', confirmLabel: 'Reset' })
  bar.showBanner(haltedBanner(runs))
  expect(doc.activeElement).not.toBe(barEl)
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)
  keyDown(doc.body, 'Escape')
  expect(await answer).toBe(false)
  expect(doc.activeElement).toBe(barEl)
  keyDown(barEl, 'Enter')
  expect(runs).toEqual(['boot'])
  bar.dispose()
})

test('recovery banners take focus and run their keys; live banners leave focus alone', () => {
  const { h, doc, main, bar, barEl } = barBeforeStage()
  expect(main.children[1]).toBe(h.root)

  const runs: string[] = []
  bar.showBanner(errorBanner(runs, [BannerCommand.Retry]))
  expect(doc.activeElement).toBe(barEl)
  expect(keyDown(barEl, 'r').defaultPrevented).toBe(true)
  // Keys no action answers stay with the page, and a button-only action has no key.
  expect(keyDown(barEl, 'x').defaultPrevented).toBe(false)
  expect(keyDown(barEl, 't').defaultPrevented).toBe(false)
  expect(runs).toEqual(['retry'])

  bar.showBanner(haltedBanner(runs))
  keyDown(barEl, 'Enter')
  expect(runs).toEqual(['retry', 'boot'])
  // Enter on the bar's own button is the button's native activation; it must not run twice.
  const button = barEl.children[1]!.children[0]!
  expect(keyDown(button, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual(['retry', 'boot'])

  // A browser can drop focus to <body> (another window closed): the banner takes focus back
  // and handles the key.
  doc.activeElement = doc.body
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(true)
  expect(doc.activeElement).toBe(barEl)
  expect(runs).toEqual(['retry', 'boot', 'boot'])

  // Keys typed into a terminal on the stage stay the terminal's, banner or not.
  const terminal = doc.createElement('textarea')
  h.root.append(terminal)
  terminal.focus()
  expect(keyDown(terminal, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual(['retry', 'boot', 'boot'])

  bar.dismissBanner('halted')
  expect(barEl.hidden).toBe(true)
  expect(keyDown(barEl, 'Enter').defaultPrevented).toBe(false)
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)

  doc.activeElement = null
  bar.showBanner({
    id: 'following',
    title: 'Waffle OS is running in another tab.',
    actions: [{ id: 'notice', label: 'Notice', onClick: () => runs.push('notice') }],
  })
  expect(doc.activeElement).toBeNull()
  // A live banner never takes keys from the page.
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual(['retry', 'boot', 'boot'])
  bar.dispose()
})

test('recovery banner keys leave browser shortcuts and IME composition alone', () => {
  const { doc, bar, barEl } = barBeforeStage()
  const runs: string[] = []
  bar.showBanner(errorBanner(runs, [BannerCommand.Accept, BannerCommand.Retry]))
  // Ctrl/Cmd+R reloads the tab, and Alt+R is a chord: neither retries.
  expect(keyDown(barEl, 'r', { ctrlKey: true }).defaultPrevented).toBe(false)
  expect(keyDown(barEl, 'r', { metaKey: true }).defaultPrevented).toBe(false)
  expect(keyDown(barEl, 'r', { altKey: true }).defaultPrevented).toBe(false)
  // Enter that confirms an IME composition is the input method's, not the banner's.
  expect(keyDown(barEl, 'Enter', { isComposing: true }).defaultPrevented).toBe(false)
  expect(keyDown(barEl, 'Enter', { keyCode: 229 }).defaultPrevented).toBe(false)
  expect(keyDown(barEl, 'Process').defaultPrevented).toBe(false)
  expect(runs).toEqual([])

  // The same holds when focus fell to <body>, and the banner leaves focus where it was.
  doc.activeElement = doc.body
  expect(keyDown(doc.body, 'r', { metaKey: true }).defaultPrevented).toBe(false)
  expect(keyDown(doc.body, 'Enter', { isComposing: true }).defaultPrevented).toBe(false)
  expect(doc.activeElement).toBe(doc.body)
  expect(runs).toEqual([])

  // Shift and Caps Lock stay plain keys, so an uppercase R still acts.
  expect(keyDown(barEl, 'R', { shiftKey: true }).defaultPrevented).toBe(true)
  expect(keyDown(barEl, 'R').defaultPrevented).toBe(true)
  expect(runs).toEqual(['retry', 'retry'])
  bar.dispose()
})

test('a disposed bar leaves no banner keys behind', () => {
  const { h, doc, bar, barEl } = barBeforeStage()
  const runs: string[] = []
  bar.showBanner(haltedBanner(runs))
  bar.dispose()
  expect(keyDown(barEl, 'Enter').defaultPrevented).toBe(false)
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual([])
  expect(h.views.keymap.label(BannerCommand.Accept)).toBeNull()
})

test('buttons retired by a pending request stay inert after its answer and after disposal', async () => {
  const { bar, barEl } = barBeforeStage()
  const runs: string[] = []
  bar.showBanner(errorBanner(runs, []))
  const button = () => barEl.children[1]!.children[0]!
  const detached = button()
  const answer = bar.request({ id: 'test', title: 'Proceed?', confirmLabel: 'Continue' })
  detached.click()
  button().click()
  expect(await answer).toBe(false)
  detached.click()
  expect(runs).toEqual([])
  const current = button()
  current.click()
  bar.dispose()
  current.click()
  expect(runs).toEqual(['retry'])
})
