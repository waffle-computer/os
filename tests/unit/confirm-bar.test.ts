import { expect, test } from 'bun:test'
import { Remedy, Wait, type State } from '../../src/session/state'
import {
  BannerCommand,
  ConfirmBar,
  ConfirmBusyError,
  summarizeHeldPaths,
  type BannerCommandValue,
  type BannerOptions,
  type ConfirmLayers,
} from '../../src/ui/confirm-bar'
import { mountPrompts, Phase, Recovery, StatusLine } from '../../src/ui'
import { defaultPrompt } from '../../src/ui/defaults'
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
function barBeforeStage(onClose?: () => void, onAbort?: () => void) {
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
    close: (id) => {
      h.engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }])
      onClose?.()
    },
  }
  const keys = h.views.keys(h.doc as unknown as Document)!
  bar = new ConfirmBar(layers)
  const options = {
    parent: main as unknown as HTMLElement,
    keys,
    before: h.root as unknown as HTMLElement,
    pageKeys: true,
  }
  const view = mountPrompts(bar, options, (slot, signal) => {
    if (onAbort) signal.addEventListener('abort', onAbort, { once: true })
    return defaultPrompt(slot, signal)
  })
  const barEl = main.children[0]!
  return { h, doc: h.doc, main, bar, barEl, view, options }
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
  const { h, doc, bar, barEl, view } = barBeforeStage()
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

  view.dispose()
})

test('a banner waits for the answer to a confirmation, and one that was up comes back', async () => {
  const { h, doc, bar, barEl, view } = barBeforeStage()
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
  view.dispose()
})

test('a recovery banner that waited takes focus and its keys once it is shown', async () => {
  const { doc, bar, barEl, view } = barBeforeStage()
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
  view.dispose()
})

test('recovery banners take focus and run their keys; live banners leave focus alone', () => {
  const { h, doc, main, bar, barEl, view } = barBeforeStage()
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
  view.dispose()
})

test('a focused button hands its focus to the only button of the next banner', () => {
  const { doc, bar, barEl, view } = barBeforeStage()
  const runs: string[] = []
  const buttons = () => barEl.children[1]!.children
  bar.showBanner(haltedBanner(runs))
  buttons()[0]!.focus()
  bar.showBanner({ ...haltedBanner(runs), id: 'update' })
  expect(barEl.dataset.confirmId).toBe('update')
  expect(doc.activeElement).toBe(buttons()[0]!)

  // Which of several buttons to press is the user's choice.
  bar.showBanner(errorBanner(runs, []))
  expect(doc.activeElement).toBe(barEl)
  // Focus that was on no button stays on the banner.
  bar.showBanner(haltedBanner(runs))
  expect(doc.activeElement).toBe(barEl)
  expect(runs).toEqual([])
  view.dispose()
})

test('recovery banner keys leave browser shortcuts and IME composition alone', () => {
  const { doc, bar, barEl, view } = barBeforeStage()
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
  view.dispose()
})

test('retirement drops old controls and keys until the user retries a fresh failure', async () => {
  const { h, doc, bar, barEl, view } = barBeforeStage()
  const status = new StatusLine()
  const calls: string[] = []
  const session = {
    state: { phase: Phase.Ready, bootId: 1 } as State,
    async saveAndReload() {
      calls.push('save')
    },
  }
  const recovery = new Recovery(bar, status, {
    isCurrent: (state) => session.state === state,
    reload: () => calls.push('reload'),
    reopen: () => calls.push('boot'),
    eraseWorkspace: () => calls.push('erase'),
    startFresh: () => calls.push('fresh'),
    settleFailedReset: async () => {
      calls.push('reset')
    },
    report: (message) => calls.push(message),
  })
  const show = (state: State) => {
    session.state = state
    if (state.phase === Phase.Booting) recovery.booting(state)
    else recovery.render(state)
  }
  const actions = barEl.children[1]!
  const passive = () => {
    recovery.updated('Stale update', () => calls.push('reload'))
    recovery.unavailable('Stale load failure')
    recovery.notice('Retired terminal')
    expect(bar.visible).toBe(true)
    expect(barEl.hidden).toBe(false)
    expect(actions.children).toHaveLength(0)
    expect(session.state.message).toBe(status.get().text)
    for (const target of [doc.body, barEl]) {
      expect(keyDown(target, 'Enter').defaultPrevented).toBe(false)
      expect(keyDown(target, 'r').defaultPrevented).toBe(false)
    }
    expect(doc.activeElement).toBe(h.root)
    expect(calls).toBeEmpty()
  }
  recovery.offer(session, 'New image')
  const save = actions.children[1]!
  expect(save.textContent).toBe('Save and reload')
  const question = bar.request({ id: 'clean', title: 'Discard?', confirmLabel: 'Discard' })
  h.root.focus()
  show({ phase: Phase.Booting, wait: Wait.Retirement, message: 'Waiting for shutdown' })
  passive()
  expect(await question).toBe(false)
  const retry: State = { phase: Phase.Failed, remedy: Remedy.Retry, message: 'Stop failed' }
  show(retry)
  const previous = actions.children[0]!
  expect(previous.textContent).toBe('Retry')
  h.root.focus()
  show({ ...retry, remedy: Remedy.Unavailable, detail: 'Worker still running' })
  save.click()
  previous.click()
  passive()
  expect(barEl.children[0]!.children[1]!.textContent).toBe('Worker still running')
  show({ ...retry })
  save.click()
  previous.click()
  expect(calls).toBeEmpty()
  expect(doc.activeElement).toBe(barEl)
  expect(keyDown(doc.body, 'r').defaultPrevented).toBe(true)
  expect(calls).toEqual(['boot'])
  view.dispose()
})

test('a disposed bar leaves no banner keys behind', () => {
  const { h, doc, bar, barEl, view } = barBeforeStage()
  const runs: string[] = []
  bar.showBanner(haltedBanner(runs))
  view.dispose()
  expect(keyDown(barEl, 'Enter').defaultPrevented).toBe(false)
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual([])
  expect(h.views.keymap.label(BannerCommand.Accept)).toBeNull()
})

test('buttons retired by a pending request stay inert after its answer and after disposal', async () => {
  const { bar, barEl, view } = barBeforeStage()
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
  view.dispose()
  current.click()
  expect(runs).toEqual(['retry'])
})

test('an absent presenter declines live requests and retirement closes only its own layer', async () => {
  const { bar, barEl, h, view, options } = barBeforeStage()
  const ask = () => bar.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Discard' })
  const first = ask()
  const old = barEl.children[1]!.children[1]!
  expect(() => mountPrompts(bar, options, defaultPrompt)).toThrow()
  view.dispose()
  expect(await first).toBe(false)
  expect(await ask()).toBe(false)
  expect(h.engine.layers).toEqual([])
  const lifetime = new AbortController()
  mountPrompts(bar, options, defaultPrompt, lifetime.signal)
  const current = ask()
  view.dispose()
  old.click()
  expect(h.engine.layers).toHaveLength(1)
  lifetime.abort()
  expect(await current).toBe(false)
  expect(h.engine.layers).toEqual([])
})

test('abort during layer opening cannot publish the question or strand its layer', async () => {
  const abort = new AbortController()
  const layers = new Set<string>()
  const owner = new ConfirmBar({
    open(id) {
      layers.add(id)
      abort.abort()
    },
    close: (id) => layers.delete(id),
  })
  const seen: string[] = []
  owner.attach(() => ({
    update(prompt) {
      if (prompt) seen.push(prompt.title)
    },
    dispose() {},
  }))
  expect(
    await owner.request({ id: 'test', title: 'Clean?', confirmLabel: 'Discard' }, abort.signal),
  ).toBe(false)
  expect(seen).toEqual([])
  expect(layers.size).toBe(0)
})

test('an interrupted presenter cannot answer during cleanup or remove its successor', async () => {
  const { bar, view, h } = barBeforeStage()
  view.dispose()
  const stop = new AbortController()
  let disposed = 0
  let answer: (() => void) | undefined
  bar.attach(
    () => ({
      update(prompt) {
        if (!prompt) return
        answer = prompt.actions[1]!.onClick
        stop.abort()
        answer()
      },
      dispose() {
        disposed++
        answer?.()
      },
    }),
    stop.signal,
  )
  const ask = () => bar.request({ id: 'test', title: 'Proceed?', confirmLabel: 'OK' })
  expect(await ask()).toBe(false)
  expect(disposed).toBe(1)
  expect(h.engine.layers).toEqual([])
  const next = bar.attach(() => ({
    update(prompt) {
      answer?.()
      prompt?.actions[0]?.onClick()
    },
    dispose() {},
  }))
  expect(await ask()).toBe(false)
  next.dispose()
})

test('failure during initial recovery delivery unwinds the root, key scope and binding', () => {
  const { bar, h, view, options, main } = barBeforeStage()
  view.dispose()
  const runs: string[] = []
  bar.showBanner(haltedBanner(runs))
  expect(() =>
    mountPrompts(bar, options, (slot, signal) => ({
      ...defaultPrompt(slot, signal),
      update() {
        throw new Error('bad paint')
      },
    })),
  ).toThrow('bad paint')
  expect(h.views.keymap.label(BannerCommand.Accept)).toBeNull()
  expect(main.children).toHaveLength(1)
  const next = mountPrompts(bar, options, defaultPrompt)
  keyDown(main.children[0]!, 'Enter')
  expect(runs).toEqual(['boot'])
  next.dispose()
})

test('obsolete recovery keys cannot move focus or run a remedy before the next announcement', () => {
  const { bar, doc, view } = barBeforeStage()
  const runs: string[] = []
  let current = true
  const field = doc.createElement('input')
  doc.body.append(field)
  field.focus()
  bar.showBanner({ ...haltedBanner(runs), current: () => current })
  expect(doc.activeElement).toBe(field)
  current = false
  doc.activeElement = doc.body
  expect(keyDown(doc.body, 'Enter').defaultPrevented).toBe(false)
  expect(doc.activeElement).toBe(doc.body)
  expect(runs).toEqual([])
  view.dispose()
})

function checkRemount(duringAbort: boolean) {
  let remount = true
  let replacement: { dispose(): void } | undefined
  const errors: unknown[] = []
  function replace() {
    if (!remount) return
    remount = false
    try {
      replacement = mountPrompts(bar, options, defaultPrompt)
    } catch (error) {
      // Event listeners need not propagate exceptions to the caller of dispose().
      errors.push(error)
    }
  }
  const { bar, main, h, view, options, barEl } = duringAbort
    ? barBeforeStage(undefined, replace)
    : barBeforeStage(replace)
  const decisions: boolean[] = []
  const failure = { phase: Phase.Failed, resetFailed: true }
  const unexpected = () => {
    throw new Error('Unexpected recovery action')
  }
  const recovery = new Recovery(bar, new StatusLine(), {
    isCurrent: (state) => state === failure,
    reopen: unexpected,
    reload: unexpected,
    eraseWorkspace: unexpected,
    startFresh: unexpected,
    report: unexpected,
    settleFailedReset: async (retry) => {
      decisions.push(retry)
    },
  })
  recovery.render(failure)
  const old = barEl.children[1]!.children
  const oldLayer = h.engine.layers[0]!.id
  view.dispose()
  expect(errors).toEqual([])
  expect(replacement).toBeDefined()
  expect(h.engine.layers).toHaveLength(1)
  expect(h.engine.layers[0]!.id).not.toBe(oldLayer)
  expect(h.views.keymap.label(BannerCommand.Accept)).not.toBeNull()
  bar.handleLayerDismissed(oldLayer)
  for (const button of old) button.click()
  expect(decisions).toEqual([])
  expect(main.children).toHaveLength(2)
  const buttons = main.children[0]!.children[1]!.children.slice()
  expect(buttons.map((button) => button.textContent)).toEqual(['Close session', 'Retry reset'])
  buttons[1]!.click()
  buttons[0]!.click()
  expect(decisions).toEqual([true])
  expect(h.engine.layers).toHaveLength(0)
  replacement!.dispose()
  expect(h.views.keymap.label(BannerCommand.Accept)).toBeNull()
}

test('failed reset can remount synchronously during layer close with one surviving scope', () => {
  checkRemount(false)
})

test('failed reset can remount from the builder abort listener with one surviving scope', () => {
  checkRemount(true)
})

test('a throwing live update returns the declined decision and permits a fresh request', async () => {
  const { bar, view, h, main, options } = barBeforeStage()
  view.dispose()
  let disposed = 0
  bar.attach(() => ({
    update(prompt) {
      if (prompt) throw new Error('Live prompt failed')
    },
    dispose() {
      disposed++
    },
  }))
  const ask = () => bar.request({ id: 'power', title: 'Power off?', confirmLabel: 'Power off' })
  const decision = ask()
  expect(await decision).toBe(false)
  expect(disposed).toBe(1)
  expect(h.engine.layers).toHaveLength(0)
  const next = mountPrompts(bar, options, defaultPrompt)
  const answer = ask()
  main.children[0]!.children[1]!.children[1]!.click()
  expect(await answer).toBe(true)
  expect(h.engine.layers).toHaveLength(0)
  next.dispose()
})
