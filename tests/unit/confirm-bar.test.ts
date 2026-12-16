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

/** The busy banner: retry on `retry`'s commands, take over on T; each run is logged in `runs`. */
function busyBanner(runs: string[], retry: readonly BannerCommandValue[]): BannerOptions {
  return {
    id: 'busy',
    title: '/home/user is held by another tab',
    takeFocus: true,
    actions: [
      { id: 'retry', label: 'Retry', commands: retry, onClick: () => runs.push('retry') },
      {
        id: 'takeover',
        label: 'Take over',
        commands: [BannerCommand.TakeOver],
        onClick: () => runs.push('takeover'),
      },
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
  expect(bar.activeId).toBe('reset')

  const enter = keyDown(doc.body, 'Enter')
  expect(enter.defaultPrevented).toBe(false)
  expect(enter.propagationStopped).toBe(false)
  expect(bar.activeId).toBe('reset')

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
  expect(bar.activeId).toBe('reset')
  confirmBtn.click()
  expect(await third).toBe(true)
  expect(barEl.hidden).toBe(true)
  expect(h.engine.layers).toEqual([])

  // 4. summarizeHeldPaths bounds long lists cleanly.
  expect(summarizeHeldPaths(['/a', '/b'])).toBe('/a, /b')
  expect(summarizeHeldPaths(['/a', '/b', '/c', '/d', '/e'])).toBe('/a, /b, /c (+2 more)')

  bar.dispose()
})

test('recovery banners take focus and run their keys; live banners leave focus alone', () => {
  const { h, doc, main, bar, barEl } = barBeforeStage()
  expect(main.children[1]).toBe(h.root)

  const runs: string[] = []
  bar.showBanner(busyBanner(runs, [BannerCommand.Retry]))
  expect(doc.activeElement).toBe(barEl)
  expect(keyDown(barEl, 'T', { shiftKey: true }).defaultPrevented).toBe(true)
  expect(keyDown(barEl, 'r').defaultPrevented).toBe(true)
  expect(keyDown(barEl, 'x').defaultPrevented).toBe(false)
  expect(runs).toEqual(['takeover', 'retry'])

  bar.showBanner(haltedBanner(runs))
  keyDown(barEl, 'Enter')
  expect(runs).toEqual(['takeover', 'retry', 'boot'])
  // Enter on the bar's own button is the button's native activation; it must not run twice.
  const button = barEl.children[1]!.children[0]!
  expect(keyDown(button, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual(['takeover', 'retry', 'boot'])

  // A browser can drop focus to <body> (another window closed): the banner takes focus back
  // and handles the key.
  doc.activeElement = doc.body
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(true)
  expect(doc.activeElement).toBe(barEl)
  expect(runs).toEqual(['takeover', 'retry', 'boot', 'boot'])

  // Keys typed into a terminal on the stage stay the terminal's, banner or not.
  const terminal = doc.createElement('textarea')
  h.root.append(terminal)
  terminal.focus()
  expect(keyDown(terminal, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual(['takeover', 'retry', 'boot', 'boot'])

  bar.dismissBanner('halted')
  expect(barEl.hidden).toBe(true)
  expect(keyDown(barEl, 'Enter').defaultPrevented).toBe(false)
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)

  doc.activeElement = null
  bar.showBanner({
    id: 'release-workspace',
    title: 'Another tab requested /home/user.',
    actions: [{ id: 'release', label: 'Release workspace', onClick: () => runs.push('release') }],
  })
  expect(doc.activeElement).toBeNull()
  // A live banner never takes keys from the page.
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual(['takeover', 'retry', 'boot', 'boot'])
  bar.dispose()
})

test('recovery banner keys leave browser shortcuts and IME composition alone', () => {
  const { doc, bar, barEl } = barBeforeStage()
  const runs: string[] = []
  bar.showBanner(busyBanner(runs, [BannerCommand.Accept, BannerCommand.Retry]))
  // Ctrl/Cmd+R reloads the tab and Ctrl/Cmd/Alt+T never takes the workspace over.
  expect(keyDown(barEl, 'r', { ctrlKey: true }).defaultPrevented).toBe(false)
  expect(keyDown(barEl, 'r', { metaKey: true }).defaultPrevented).toBe(false)
  expect(keyDown(barEl, 't', { ctrlKey: true }).defaultPrevented).toBe(false)
  expect(keyDown(barEl, 't', { altKey: true }).defaultPrevented).toBe(false)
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

  // Shift and Caps Lock stay plain keys, so an uppercase T or R still acts.
  expect(keyDown(barEl, 'T', { shiftKey: true }).defaultPrevented).toBe(true)
  expect(keyDown(barEl, 'R').defaultPrevented).toBe(true)
  expect(runs).toEqual(['takeover', 'retry'])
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
