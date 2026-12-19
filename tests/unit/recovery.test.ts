import { describe, expect, test } from 'bun:test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { ShellReadiness } from '../../src/session/shell-startup'
import { HaltReason, Phase, Remedy, Wait, type State } from '../../src/session/state'
import {
  BannerCommand,
  type BannerAction,
  type BannerOptions,
  type ConfirmBar,
  type ConfirmRequestOptions,
} from '../../src/ui/confirm-bar'
import { NOTICE, LiveConfirm, Recovery, RecoveryBanner, StatusLine } from '../../src/ui/recovery'

/** Records what Recovery shows; the real bar's DOM is covered by its own tests. */
class BarSpy {
  banners: BannerOptions[] = []
  requests: ConfirmRequestOptions[] = []
  activeId: string | undefined
  answer: (accepted: boolean) => void = () => {}

  showBanner(options: BannerOptions): void {
    this.banners.push(options)
    this.activeId = options.id
  }

  dismissBanner(id: string): void {
    if (id === this.activeId) this.activeId = undefined
  }

  request(options: ConfirmRequestOptions): Promise<boolean> {
    this.requests.push(options)
    this.activeId = options.id
    return new Promise((resolve) => {
      this.answer = resolve
    })
  }
}

function setup(isCurrent: (state: State | undefined) => boolean = () => true) {
  const bar = new BarSpy()
  const doc = { title: '' }
  const statusEl = { textContent: '', ownerDocument: doc } as unknown as HTMLElement
  const calls: string[] = []
  const recovery = new Recovery(bar as unknown as ConfirmBar, new StatusLine(statusEl), {
    isCurrent,
    reload: () => calls.push('reload'),
    reopen: () => calls.push('reopen'),
    eraseWorkspace: () => calls.push('erase'),
    startFresh: () => calls.push('fresh'),
    settleFailedReset: async (retry) => {
      calls.push(retry ? 'retry-reset' : 'close')
    },
    report: (message) => calls.push(`report:${message}`),
  })
  return { bar, doc, statusEl, calls, recovery }
}

const closed = (fields: Partial<State>): State => ({ phase: Phase.Closed, ...fields })

const RESTARTED = 'Waffle OS restarted here from the saved disk.'
const FOLLOWING = 'Waffle OS is running in another tab.'
const following = (fields: Partial<State> = {}): State => ({
  phase: Phase.Following,
  message: FOLLOWING,
  ...fields,
})

function only(bar: BarSpy): BannerOptions {
  expect(bar.banners).toHaveLength(1)
  return bar.banners[0]!
}

function run(action: BannerAction | undefined): void {
  expect(action).toBeDefined()
  action!.onClick()
}

describe('Recovery', () => {
  test('a startup wait on the previous owner shows in the bar until the wait ends', () => {
    const { bar, statusEl, recovery } = setup()
    const message = 'Waiting for a closing tab or worker to release waffle-disks/waffle-os/meta.'
    recovery.booting({ wait: Wait.StorageHandoff, message })
    const banner = only(bar)
    expect(banner).toMatchObject({ id: RecoveryBanner.Waiting, title: message, actions: [] })
    // Nothing to act on, so it never takes focus or keys.
    expect(banner.takeFocus).toBeUndefined()
    expect(statusEl.textContent).toBe(message)
    recovery.booting({})
    expect(bar.activeId).toBeUndefined()
    expect(statusEl.textContent).toBe('Booting')
  })

  test('only a corrupt workspace offers an erase button beside Retry', () => {
    const { bar, calls, recovery } = setup()
    recovery.render({
      phase: Phase.Failed,
      code: VfsErrorCode.CorruptDisk,
      remedy: Remedy.EraseWorkspace,
      message: 'Erase it to start again.',
    })
    const banner = only(bar)
    expect(banner.id).toBe(RecoveryBanner.Error)
    const [retry, erase] = banner.actions
    expect(retry).toMatchObject({
      label: 'Retry',
      commands: [BannerCommand.Accept, BannerCommand.Retry],
    })
    expect(retry!.primary).toBe(false)
    expect(banner.actions).toHaveLength(2)
    expect(erase).toMatchObject({ label: 'Erase workspace', danger: true })
    // Erasing cannot be undone, so no key runs it.
    expect(erase!.commands).toBeUndefined()
    run(erase)
    run(retry)
    expect(calls).toEqual(['erase', 'reopen'])
  })

  test('a failed storage open offers only Retry and shows the browser error', () => {
    const { bar, calls, recovery } = setup()
    const message = 'Files may still be there.'
    const detail = 'InvalidStateError: the state had changed'
    recovery.render({
      phase: Phase.Failed,
      code: VfsErrorCode.StorageRestartRequired,
      remedy: Remedy.Retry,
      message,
      detail,
    })
    const banner = only(bar)
    expect(banner).toMatchObject({
      id: RecoveryBanner.Error,
      title: message,
      detail,
      takeFocus: true,
    })
    expect(banner.actions).toHaveLength(1)
    const [retry] = banner.actions
    expect(retry).toMatchObject({
      label: 'Retry',
      primary: true,
      commands: [BannerCommand.Accept, BannerCommand.Retry],
    })
    run(retry)
    expect(calls).toEqual(['reopen'])
    expect(bar.requests).toEqual([])
  })

  test('other failures only retry', () => {
    const { bar, recovery } = setup()
    recovery.render({ phase: Phase.Failed, remedy: Remedy.Retry, message: 'Storage failed.' })
    expect(bar.banners.at(-1)!.actions.map((action) => action.label)).toEqual(['Retry'])
  })

  test('cleared site data offers only a fresh start, on Enter', () => {
    const { bar, calls, recovery } = setup()
    const message = "The browser's data for this site was cleared."
    recovery.render({
      phase: Phase.Failed,
      code: VfsErrorCode.OwnerLost,
      remedy: Remedy.StartFresh,
      message,
      detail: 'NotFoundError: gone',
    })
    const banner = only(bar)
    expect(banner).toMatchObject({
      id: RecoveryBanner.Error,
      title: message,
      detail: 'NotFoundError: gone',
      takeFocus: true,
    })
    expect(banner.actions).toHaveLength(1)
    expect(banner.actions[0]).toMatchObject({
      label: 'Start fresh',
      primary: true,
      commands: [BannerCommand.Accept],
    })
    run(banner.actions[0])
    expect(calls).toEqual(['fresh'])
    // The session shows progress at once, so there is no button left to press twice.
    recovery.booting({ message: 'Starting a fresh workspace.' })
    expect(bar.activeId).toBeUndefined()
  })

  test('a boot the session starts by itself clears a recovery banner it no longer needs', () => {
    const { bar, statusEl, recovery } = setup()
    recovery.render(following())
    expect(bar.activeId).toBe(RecoveryBanner.Following)
    recovery.booting()
    expect(bar.activeId).toBeUndefined()
    expect(statusEl.textContent).toBe('Booting')

    recovery.render(closed({ haltReason: HaltReason.Halt }))
    recovery.resetting()
    expect(bar.activeId).toBeUndefined()

    // A live confirmation is not a recovery banner: progress leaves it alone.
    bar.activeId = LiveConfirm.Reset
    recovery.booting()
    expect(bar.activeId).toBe(LiveConfirm.Reset)
  })

  test('following another tab is a notice with nothing to act on, not a failure', () => {
    const { bar, doc, statusEl, calls, recovery } = setup()
    recovery.render(following())
    const banner = only(bar)
    expect(banner).toMatchObject({
      id: RecoveryBanner.Following,
      title: FOLLOWING,
      detail: 'It starts here when the workspace is available.',
      actions: [],
    })
    // No focus, so no key the banner would swallow and no Retry that could do nothing.
    expect(banner.takeFocus).toBeUndefined()
    expect(statusEl.textContent).toBe(FOLLOWING)
    expect(doc.title).toBe('Waffle OS')
    expect(calls).toEqual([])

    // The leader still starting is the same notice with its own words.
    const starting = 'Waffle OS is starting in another tab.'
    recovery.render(following({ wait: Wait.Leader, message: starting }))
    expect(bar.banners.at(-1)).toMatchObject({ id: RecoveryBanner.Following, title: starting })

    // The version mismatch already tells the user how to proceed.
    const other =
      'Another tab runs a different version of Waffle OS. Close that tab to run it here.'
    recovery.render(following({ wait: Wait.OtherVersion, message: other }))
    expect(bar.banners.at(-1)).toMatchObject({ title: other, detail: undefined, actions: [] })
    expect(calls).toEqual([])
  })

  test('taking over clears the following notice as this tab boots', () => {
    const { bar, statusEl, recovery } = setup()
    recovery.render(following())
    recovery.booting({})
    expect(bar.activeId).toBeUndefined()
    expect(statusEl.textContent).toBe('Booting')
    recovery.live({ phase: Phase.Ready, backend: 'opfs', message: RESTARTED }, ShellReadiness.Ready)
    expect(bar.activeId).toBeUndefined()
    expect(statusEl.textContent).toBe(`${RESTARTED} Ready · /home/user · OPFS`)
  })

  test('a superseded runtime returning through presence shows progress, not a failure', () => {
    const { bar, doc, statusEl, calls, recovery } = setup()
    recovery.render(following())
    recovery.render(closed({ haltReason: HaltReason.Superseded, synced: false }))
    expect(bar.activeId).toBeUndefined()
    expect(statusEl.textContent).toBe('Booting')
    expect(doc.title).toBe('Waffle OS')
    expect(calls).toEqual([])
  })

  test('halts and an exited init each offer Enter to boot', () => {
    const cases = [
      closed({ haltReason: HaltReason.Halt }),
      closed({ haltReason: HaltReason.PowerOff }),
      closed({ haltReason: HaltReason.InitExited, message: 'Kernel panic: init exited' }),
    ]
    for (const state of cases) {
      const { bar, calls, recovery } = setup()
      recovery.render(state)
      const banner = only(bar)
      expect(banner.id).toBe(RecoveryBanner.Halted)
      expect(banner.takeFocus).toBe(true)
      run(banner.actions.find((action) => action.commands?.includes(BannerCommand.Accept)))
      expect(calls).toEqual(['reopen'])
    }
  })

  test('a clean reboot reopens without a banner', () => {
    const { bar, calls, recovery } = setup()
    recovery.render(closed({ haltReason: HaltReason.Reboot }))
    expect(bar.banners).toEqual([])
    expect(calls).toEqual(['reopen'])
  })

  test('errors show their message and detail once, with retry on Enter or r', () => {
    const { bar, statusEl, calls, recovery } = setup()
    recovery.render({ phase: Phase.Failed, message: 'Boot failed.', detail: 'OPFS is full.' })
    const banner = only(bar)
    expect(banner).toMatchObject({ id: RecoveryBanner.Error, detail: 'OPFS is full.' })
    expect(statusEl.textContent).toBe('Boot failed.')
    const retry = banner.actions[0]!
    expect(retry.commands).toEqual([BannerCommand.Accept, BannerCommand.Retry])
    retry.onClick()
    expect(calls).toEqual(['reopen'])
  })

  test('a failed reset asks in the confirm bar and settles with the answer', async () => {
    const { bar, calls, recovery } = setup()
    recovery.render({ phase: Phase.Failed, message: 'rm failed', resetFailed: true })
    expect(bar.banners).toEqual([])
    expect(bar.requests.map((request) => request.id)).toEqual([LiveConfirm.RetryReset])
    bar.answer(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual(['retry-reset'])
  })

  test('ready dismisses recovery banners and leaves live ones', () => {
    const { bar, doc, recovery } = setup()
    recovery.render({ phase: Phase.Failed, message: 'Boot failed.' })
    expect(doc.title).toBe('Waffle OS · Error')
    recovery.live({ phase: Phase.Ready, backend: 'opfs' }, ShellReadiness.Ready)
    expect(bar.activeId).toBeUndefined()
    expect(doc.title).toBe('Waffle OS')
    bar.activeId = LiveConfirm.Clipboard
    recovery.live({ phase: Phase.Ready, backend: 'opfs' }, ShellReadiness.Ready)
    expect(bar.activeId).toBe(LiveConfirm.Clipboard)
  })

  test('the status says Ready only with a shell to type into', () => {
    const { statusEl, recovery } = setup()
    const state: State = { phase: Phase.Ready, backend: 'opfs', message: 'Home reset.' }
    recovery.live(state, ShellReadiness.Starting)
    expect(statusEl.textContent).toBe('Home reset. Starting shell…')
    recovery.live(state, ShellReadiness.Ended)
    expect(statusEl.textContent).toBe('Home reset. Shell ended')
    recovery.live(state, ShellReadiness.Ready)
    expect(statusEl.textContent).toBe('Home reset. Ready · /home/user · OPFS')
  })

  test('a boot with something to say shows it once, until dismissed or the next boot', () => {
    const { bar, recovery } = setup()
    const state: State = { phase: Phase.Ready, backend: 'opfs', message: RESTARTED }
    recovery.live(state, ShellReadiness.Ready)
    recovery.opened(state)
    const notice = only(bar)
    expect(notice).toMatchObject({ id: NOTICE, title: RESTARTED })
    expect(notice.takeFocus).toBeUndefined()
    // Ready is published again for the same boot: an open notice stays, a dismissed one is gone.
    recovery.live(state, ShellReadiness.Ready)
    expect(bar.activeId).toBe(NOTICE)
    run(notice.actions[0])
    recovery.live(state, ShellReadiness.Ready)
    expect(bar.activeId).toBeUndefined()

    recovery.opened(state)
    recovery.booting()
    expect(bar.activeId).toBeUndefined()
    recovery.opened({ phase: Phase.Ready, backend: 'opfs' })
    expect(bar.activeId).toBeUndefined()
  })

  test('a notice gives way to a later one, and the next boot clears it', () => {
    const { bar, recovery } = setup()
    recovery.notice('Terminal 2 could not open.')
    recovery.notice('Terminal 3 could not open.')
    expect(bar.banners.map(({ title }) => title)).toEqual([
      'Terminal 2 could not open.',
      'Terminal 3 could not open.',
    ])
    expect(bar.activeId).toBe(NOTICE)
    recovery.booting()
    expect(bar.activeId).toBeUndefined()
  })

  test('an unavailable session offers a retry', () => {
    const { bar, calls, recovery } = setup()
    recovery.unavailable('Cross-origin isolation is off.')
    const banner = only(bar)
    expect(banner).toMatchObject({
      id: RecoveryBanner.Error,
      title: 'Cross-origin isolation is off.',
    })
    banner.actions[0]!.onClick()
    expect(calls).toEqual(['reopen'])
  })
})

for (const remedy of [Remedy.StartFresh, Remedy.Retry, Remedy.EraseWorkspace]) {
  test(`a stale ${remedy} banner cannot act on a new session`, () => {
    let state: State = { phase: Phase.Failed, remedy }
    const { recovery, bar, calls } = setup((candidate) => candidate === state)
    recovery.render(state)
    const { actions } = only(bar)
    expect(actions.length).toBeGreaterThan(0)
    state = { phase: Phase.Ready, bootId: 2 }
    for (const action of actions) run(action)
    recovery.live(state, ShellReadiness.Ready)
    for (const action of actions) run(action)
    expect(calls).toEqual([])
  })
}

test('a replaced Failed object invalidates its actions even before the new state is rendered', () => {
  let state: State = { phase: Phase.Failed, remedy: Remedy.Reload, message: 'Network failed' }
  const { recovery, bar, calls } = setup((candidate) => candidate === state)
  recovery.render(state)
  const old = only(bar)
  expect(old.title).toBe('Waffle was updated')
  expect(old.actions.map((action) => action.label)).toEqual(['Reload'])
  expect(old.actions[0]?.commands).toBeUndefined()
  state = { ...state }
  run(old.actions[0])
  recovery.booting()
  recovery.render(state)
  run(old.actions[0])
  expect(calls).toEqual([])
  run(bar.banners.at(-1)!.actions[0])
  expect(calls).toEqual(['reload'])
})

function offerFixture() {
  const { bar, recovery } = setup()
  const attempts: number[] = []
  const saving = Promise.withResolvers<void>()
  const session = {
    state: { phase: Phase.Ready, bootId: 1 } as State,
    saveAndReload(id: number) {
      attempts.push(id)
      return saving.promise
    },
  }
  const shown = () => bar.banners.at(-1)!
  return { bar, recovery, shown, attempts, saving, session }
}

for (const first of [true, false]) {
  test(`a refusal arriving ${first ? 'before' : 'after'} an update stays visible until dismissed`, () => {
    const { bar, recovery, session, shown, attempts } = offerFixture()
    if (first) recovery.notice('Terminal refused')
    recovery.offer(session, 'Could not load')
    if (!first) recovery.notice('Terminal refused')
    expect(shown().title).toBe('Terminal refused')
    run(shown().actions[0])
    const update = shown()
    expect(update.title).toBe('Waffle was updated')
    expect(update.takeFocus).toBeUndefined()
    expect(update.actions.map((action) => action.label)).toEqual(['Later', 'Save and reload'])
    expect(update.actions.some((action) => action.commands)).toBe(false)
    run(update.actions[0])
    expect(bar.activeId).toBeUndefined()
    run(update.actions[1])
    expect(attempts).toEqual([])
    recovery.offer(session, 'Another failure')
    expect(shown().detail).toContain('Another failure')
    recovery.booting()
    expect(bar.activeId).toBeUndefined()
  })
}

test('replacing controls during a save keeps one action and presents a failed preflight once', async () => {
  const { recovery, session, shown, attempts, saving } = offerFixture()
  recovery.offer(session, 'Could not load')
  const accept = shown().actions[1]
  run(accept)
  run(accept)
  expect(shown().actions).toEqual([])
  recovery.notice('Terminal refused')
  run(shown().actions[0])
  expect(shown().actions).toEqual([])
  session.state = { ...session.state, saveError: 'The disk is full' }
  recovery.live(session.state, ShellReadiness.Ready)
  saving.resolve()
  await saving.promise
  expect(shown().detail).toContain('The disk is full')
  expect(shown().actions[1]?.label).toBe('Save and reload')
  expect(attempts).toEqual([1])
  session.state = { ...session.state, bootId: 2 }
  run(shown().actions[1])
  expect(attempts).toEqual([1])
})

test('a safe close awaiting navigation does not offer Boot', () => {
  const { bar, recovery, calls } = setup()
  recovery.render({
    phase: Phase.Closed,
    reloading: true,
    synced: true,
    haltReason: HaltReason.PowerOff,
  })
  expect(bar.activeId).toBeUndefined()
  expect(calls).toEqual([])
})

test('a late terminal refusal cannot replace blocking recovery', () => {
  const { recovery, bar } = setup()
  recovery.render({ phase: Phase.Failed, remedy: Remedy.Reload, message: 'Module unavailable' })
  recovery.notice('A retired terminal refused')
  expect(only(bar).actions[0]!.label).toBe('Reload')
})
