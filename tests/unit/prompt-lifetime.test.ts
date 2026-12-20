import { expect, test } from 'bun:test'
import { VfsError, VfsErrorCode } from '@waffle-os/runtime'
import { failure } from '../../src/session/storage'
import {
  bindLiveConfirmations,
  ConfirmBar,
  Phase,
  Recovery,
  Remedy,
  StatusLine,
  type Prompt,
  type State,
} from '../../src/ui'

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
