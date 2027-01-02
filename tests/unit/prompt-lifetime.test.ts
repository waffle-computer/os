import { expect, test } from 'bun:test'
import { VfsError, VfsErrorCode } from '@waffle-os/runtime'
import { Phase, Remedy, type State } from '../../src/session/state'
import { failure } from '../../src/session/storage'
import { createHostedKeys } from '../../src/shortcuts'
import { BannerCommand, ConfirmBar, type Prompt } from '../../src/ui/confirm-bar'
import { mountPrompts } from '../../src/ui/prompt-view'
import { bindLiveConfirmations, Recovery } from '../../src/ui/recovery'
import { defaultPrompt } from '../../src/ui/shared-defaults'
import { StatusLine } from '../../src/ui/status'
import { FakeDocument, FakeEvent, type FakeElement } from './wm/fake-dom'

function presenter() {
  const layers = new Set<string>()
  const bar = new ConfirmBar({ open: (id) => layers.add(id), close: (id) => layers.delete(id) })
  let shown: Prompt | null = null
  const attach = () =>
    bar.attach(() => ({
      update(prompt) {
        shown = prompt
      },
      dispose() {
        shown = null
      },
    }))
  return { bar, layers, attach, shown: () => shown }
}

test('live reset and clean requests decline with no responder and on detach', async () => {
  const { bar, attach, shown, layers } = presenter()
  const session: Parameters<typeof bindLiveConfirmations>[0] = {}
  bindLiveConfirmations(session, bar)
  const { confirmReset, confirmClean } = session.confirmations!
  const { signal } = new AbortController()
  expect(await confirmReset(signal)).toBe(false)
  const first = attach()
  const clean = confirmClean(['/old', '/other'], signal)
  expect(bar.visible).toBe(true)
  expect(shown()?.detail).toBe('/old, /other')
  const stale = shown()!.actions[1]!
  first.dispose()
  expect(bar.visible).toBe(false)
  expect(await clean).toBe(false)
  const second = attach()
  const reset = confirmReset(signal)
  stale.onClick()
  expect(layers.size).toBe(1)
  second.dispose()
  expect(await reset).toBe(false)
  expect(layers.size).toBe(0)
})

test('visibility follows the current delivery across detachment and replacement', () => {
  const { bar, attach } = presenter()
  let current = true
  bar.showBanner({ id: 'waiting', title: 'Waiting', actions: [], current: () => current })
  expect(bar.visible).toBe(false)
  const first = attach()
  expect(bar.visible).toBe(true)
  first.dispose()
  expect(bar.visible).toBe(false)
  const replacement = attach()
  expect(bar.visible).toBe(true)
  current = false
  expect(bar.visible).toBe(false)
  replacement.dispose()
})

test('a status listener sees the current announcement and no delivery after abort', () => {
  const status = new StatusLine()
  status.announce('Ready')
  const stop = new AbortController()
  const first: string[] = []
  const next: string[] = []
  const another = new AbortController()
  status.subscribe(({ text }) => {
    if (text === 'Booting') stop.abort()
  }, another.signal)
  status.subscribe(({ text }) => first.push(text), stop.signal)
  status.announce('Booting')
  status.subscribe(({ text }) => next.push(text), another.signal)
  status.announce('Booting')
  status.announce('Failed', 'Error')
  expect(first).toEqual(['Ready'])
  expect(next).toEqual(['Booting', 'Failed'])
  expect(status.get().titleSuffix).toBe('Error')
  another.abort()
})

const restart = failure(new VfsError(VfsErrorCode.StorageRestartRequired, 'opfs', 'refused'))
const failures: State[] = [
  { phase: Phase.Failed, ...restart },
  { phase: Phase.Failed, remedy: Remedy.StartFresh },
  { phase: Phase.Failed, remedy: Remedy.EraseWorkspace },
  { phase: Phase.Failed, remedy: Remedy.Reload },
  { phase: Phase.Failed, resetFailed: true },
]

for (const initial of failures) {
  test(`only a current ${initial.remedy ?? 'reset'} decision can clear input or dispatch`, () => {
    const { bar, attach, shown, layers } = presenter()
    let state = initial
    const effects: string[] = []
    const boot = () => effects.push('clear', 'boot')
    const recovery = new Recovery(bar, new StatusLine(), {
      isCurrent: (candidate) => candidate === state,
      reopen: boot,
      eraseWorkspace: boot,
      startFresh: boot,
      reload: () => effects.push('reload'),
      settleFailedReset: async (retry) => {
        effects.push(retry ? 'reset' : 'close')
      },
      report: (message) => effects.push(message),
    })
    const view = attach()
    recovery.render(state)
    const old = shown()!
    if (initial.remedy === Remedy.Retry) expect(old.title).toContain('restart the browser')
    view.dispose()
    const rebound = attach()
    for (const action of old.actions) action.onClick()
    const previous = shown()!
    state = { phase: Phase.Booting }
    for (const action of previous.actions) action.onClick()
    recovery.booting()
    state = { ...initial }
    recovery.render(state)
    for (const action of previous.actions) action.onClick()
    expect(effects).toEqual([])
    const current = shown()!.actions.at(-1)!
    current.onClick()
    const accepted = effects.slice()
    expect(accepted.length).toBeGreaterThan(0)
    current.onClick()
    rebound.dispose()
    attach()
    expect(shown()).toBeNull()
    expect(layers.size).toBe(0)
    expect(effects).toEqual(accepted)
  })
}

function promptHost(pageKeys: boolean) {
  const doc = new FakeDocument()
  const main = doc.createElement('main')
  const guest = doc.createElement('textarea')
  const outside = doc.createElement('input')
  doc.body.append(main, outside)
  main.append(guest)
  const { bar } = presenter()
  const parent = main as unknown as HTMLElement
  const attach = (signal: AbortSignal) => {
    const keys = createHostedKeys(doc as unknown as Document, signal, {
      roots: [parent],
      pageKeys,
      dismiss: () => bar.dismissActiveLayer(),
    })
    mountPrompts(bar, { keys, parent, pageKeys }, defaultPrompt, signal)
    return keys
  }
  const owner = new AbortController()
  const keys = attach(owner.signal)
  return { doc, main, guest, outside, bar, owner, attach, keys }
}

function press(target: FakeElement, key: string, code = key) {
  const down = new FakeEvent('keydown', { key, code })
  const up = new FakeEvent('keyup', { key, code })
  target.dispatchEvent(down)
  target.dispatchEvent(up)
  return [down.defaultPrevented, up.defaultPrevented]
}

test('a single host owns Escape for a live question, including its release', async () => {
  const { doc, guest, outside, bar, owner, attach } = promptHost(false)
  const next = new AbortController()
  expect(() => attach(next.signal)).toThrow('already attached')
  expect(doc.body.listenerCount('keydown')).toBe(1)
  expect(doc.body.listenerCount('keyup')).toBe(1)
  guest.focus()
  const answer = bar.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Clean' })
  expect(press(guest, 'Enter')).toEqual([false, false])
  expect(press(outside, 'Escape')).toEqual([false, false])
  expect(press(doc.body, 'Escape')).toEqual([false, false])
  const escape = { key: 'Escape', code: 'Escape' }
  expect(guest.dispatchEvent(new FakeEvent('keydown', { ...escape, isComposing: true }))).toBe(true)
  expect(guest.dispatchEvent(new FakeEvent('keydown', { ...escape, keyCode: 229 }))).toBe(true)
  expect(bar.visible).toBe(true)
  expect(press(guest, 'Escape')).toEqual([true, true])
  expect(await answer).toBe(false)
  expect(press(guest, 'Escape')).toEqual([false, false])
  owner.abort()
  expect(doc.body.listenerCount('keydown')).toBe(0)
  expect(doc.body.listenerCount('keyup')).toBe(0)
  attach(next.signal)
  const pending = bar.request({ id: 'reset', title: 'Delete?', confirmLabel: 'Delete' })
  next.abort()
  expect(await pending).toBe(false)
})

test('recovery keys leave guest typing, outside focus and native button activation alone', () => {
  const { doc, main, guest, outside, bar, owner } = promptHost(true)
  const actions: string[] = []
  bar.showBanner({
    id: 'recovery',
    title: 'Retry?',
    takeFocus: true,
    actions: [
      {
        id: 'retry',
        label: 'Retry',
        commands: [BannerCommand.Retry, BannerCommand.Accept],
        onClick: () => actions.push('retry'),
      },
    ],
  })
  const prompt = doc.activeElement!
  const button = main.querySelector('button')!
  expect(press(prompt, 'Enter')).toEqual([true, true])
  expect(press(button, 'Enter')).toEqual([false, false])
  expect(press(button, 'r', 'KeyR')).toEqual([true, true])
  expect(press(guest, 'Enter')).toEqual([false, false])
  expect(press(outside, 'r', 'KeyR')).toEqual([false, false])
  expect(press(doc.body, 'Enter')).toEqual([true, true])
  expect(doc.activeElement).toBe(prompt)
  bar.dismissBanner('recovery')
  expect(doc.activeElement).not.toBe(prompt)
  expect(press(doc.body, 'Enter')).toEqual([false, false])
  expect(actions).toEqual(['retry', 'retry', 'retry'])
  owner.abort()
})

test('holding Escape through the next question does not dismiss it', async () => {
  const { guest, bar, owner } = promptHost(true)
  const ask = () => bar.request({ id: 'reset', title: 'Delete?', confirmLabel: 'Delete' })
  const escape = { key: 'Escape', code: 'Escape' }
  const first = ask()
  expect(guest.dispatchEvent(new FakeEvent('keydown', escape))).toBe(false)
  expect(await first).toBe(false)
  const second = ask()
  expect(guest.dispatchEvent(new FakeEvent('keydown', { ...escape, repeat: true }))).toBe(false)
  expect(guest.dispatchEvent(new FakeEvent('keyup', escape))).toBe(false)
  expect(bar.visible).toBe(true)
  owner.abort()
  expect(await second).toBe(false)
})

test('a host has only its own scoped bindings and retires them on detach', () => {
  const { keys, owner, guest, outside, main } = promptHost(false)
  const parent = main as unknown as HTMLElement
  const binding = { keys: 'Alt+Shift+[KeyL]', command: 'next' }
  const runs: string[] = []
  const scope = keys.scope(parent, {
    bindings: [binding],
    commands: {
      next: () => {
        runs.push('next')
      },
    },
  })
  const next = () =>
    new FakeEvent('keydown', { key: 'L', code: 'KeyL', altKey: true, shiftKey: true })
  expect(keys.label('wm.new-terminal')).toBeNull()
  expect(keys.label(binding.command)).not.toBeNull()
  expect(guest.dispatchEvent(next())).toBe(false)
  expect(outside.dispatchEvent(next())).toBe(true)
  owner.abort()
  expect(guest.dispatchEvent(next())).toBe(true)
  expect(keys.label(binding.command)).toBeNull()
  expect(() => scope.attach(parent)).toThrow()
  expect(runs).toEqual(['next'])
})
