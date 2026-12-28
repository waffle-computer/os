import { describe, expect, test } from 'bun:test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { ShellReadiness } from '../../src/session/shell-startup'
import { HaltReason, Phase, Remedy, Wait, type State } from '../../src/session/state'
import {
  BannerCommand,
  type BannerAction,
  type BannerOptions,
  ConfirmBar,
} from '../../src/ui/confirm-bar'
import {
  bindLiveConfirmations,
  NOTICE,
  LiveConfirm,
  Recovery,
  RecoveryBanner,
} from '../../src/ui/recovery'
import { StatusLine } from '../../src/ui/status'

function setup(
  isCurrent: (state: State | undefined) => boolean = () => true,
  onClose?: () => void,
  openBootMenu?: () => void,
) {
  const layers = new Set<string>()
  const owner = new ConfirmBar({
    open: (id) => layers.add(id),
    close(id) {
      layers.delete(id)
      onClose?.()
    },
  })
  const bar = { banners: [] as BannerOptions[], activeId: undefined as string | undefined }
  const attach = () =>
    owner.attach(() => ({
      update(prompt) {
        if (prompt) bar.banners.push(prompt)
        bar.activeId = prompt?.id
      },
      dispose: () => {
        bar.activeId = undefined
      },
    }))
  const view = attach()
  const status = new StatusLine()
  const calls: string[] = []
  const recovery = new Recovery(owner, status, {
    isCurrent,
    reload: () => calls.push('reload'),
    reopen: () => calls.push('reopen'),
    openBootMenu,
    eraseWorkspace: () => calls.push('erase'),
    startFresh: () => calls.push('fresh'),
    settleFailedReset: async (retry) => {
      calls.push(retry ? 'retry-reset' : 'close')
    },
    report: (message) => calls.push(`report:${message}`),
  })
  return { bar, owner, layers, attach, view, status, calls, recovery }
}

const closed = (fields: Partial<State>): State => ({ phase: Phase.Closed, ...fields })

const RESTARTED = 'Waffle OS restarted here from the saved disk.'
const FOLLOWING = 'Waffle OS is running in another tab.'
const following = (fields: Partial<State> = {}): State => ({
  phase: Phase.Following,
  message: FOLLOWING,
  ...fields,
})

function only(bar: ReturnType<typeof setup>['bar']): BannerOptions {
  expect(bar.banners).toHaveLength(1)
  return bar.banners[0]!
}

function run(action: BannerAction | undefined): void {
  expect(action).toBeDefined()
  action!.onClick()
}

describe('Recovery', () => {
  test('a startup wait on the previous owner shows in the bar until the wait ends', () => {
    const { bar, status, recovery } = setup()
    const message = 'Waiting for a closing tab or worker to release waffle-os-home.abc.'
    recovery.booting({ wait: Wait.StorageHandoff, message })
    const banner = only(bar)
    expect(banner).toMatchObject({ id: RecoveryBanner.Waiting, title: message, actions: [] })
    // Nothing to act on, so it never takes focus or keys.
    expect(banner.takeFocus).toBeUndefined()
    expect(status.get().text).toBe(message)
    recovery.booting({})
    expect(bar.activeId).toBeUndefined()
    expect(status.get().text).toBe('Booting')
  })

  test('a wait published during progress keeps its banner even with identical text', () => {
    const { bar, status, recovery } = setup()
    const controller = new AbortController()
    status.subscribe(({ text, booting }) => {
      if (booting) recovery.booting({ message: text, wait: Wait.StorageHandoff })
    }, controller.signal)
    recovery.booting({ message: 'Opening storage' })
    controller.abort()
    expect(status.get().booting).toBe(false)
    expect(bar.activeId).toBe(RecoveryBanner.Waiting)
  })

  test('a failure published while a notice is drawn keeps its status and Retry', () => {
    const { owner, view, status, recovery, calls } = setup()
    view.dispose()
    const shown: BannerOptions[] = []
    const update = (prompt: BannerOptions | null) => {
      if (!prompt) return
      shown.push(prompt)
      if (prompt.id === NOTICE) recovery.unavailable('Storage unavailable')
    }
    const binding = owner.attach(() => ({ update, dispose() {} }))
    recovery.booting()
    recovery.notice('Save failed')
    expect(status.get()).toMatchObject({ text: 'Storage unavailable', booting: false })
    expect(shown.at(-1)?.id).toBe(RecoveryBanner.Error)
    run(shown.at(-1)?.actions[0])
    expect(calls).toEqual(['reopen'])
    binding.dispose()
  })

  test('retention takes precedence over a failed reset, reload progress and a closed reboot', () => {
    const retained: State = {
      phase: Phase.Failed,
      remedy: Remedy.Unavailable,
      detail: 'Still held',
    }
    const { bar, layers, status, recovery, calls } = setup()
    for (const state of [
      { ...retained, resetFailed: true, message: 'Reset failed' },
      { ...retained, reloading: true, message: 'Update failed' },
      { ...retained, phase: Phase.Closed, haltReason: HaltReason.Reboot },
    ]) {
      recovery.render(state)
      const title = state.message ?? 'Boot failed.'
      const banner = bar.banners.at(-1)
      expect(banner).toMatchObject({
        id: RecoveryBanner.Error,
        title,
        detail: 'Still held',
        actions: [],
      })
      expect(banner?.takeFocus).toBeUndefined()
      expect(status.get().text).toBe(title)
      expect(status.get().titleSuffix).toBe('Error')
      expect(layers.size).toBe(0)
      expect(calls).toEqual([])
    }
  })

  test('the final save error remains visible through retention and release', () => {
    const { bar, recovery } = setup()
    const failure = {
      phase: Phase.Failed,
      detail: 'Stop refused.',
      saveError: 'Save failed.',
    } as const
    for (const remedy of [Remedy.Unavailable, Remedy.Retry]) {
      recovery.render({ ...failure, remedy })
      expect(bar.banners.at(-1)?.detail).toBe('Stop refused. Save failed.')
    }
    recovery.render({ ...failure, remedy: Remedy.Retry, detail: 'Save failed.' })
    expect(bar.banners.at(-1)?.detail).toBe('Save failed.')
    recovery.render({ ...failure, remedy: Remedy.Unavailable, message: 'Save failed.' })
    expect(bar.banners.at(-1)?.detail).toBe('Stop refused.')
  })

  test('reconnecting paints a settled shutdown without replaying a reboot', () => {
    const { bar, calls, recovery, status } = setup()
    const reboot = closed({ haltReason: HaltReason.Reboot })
    recovery.render(reboot, { replay: true })
    expect(calls).toEqual([])
    expect(only(bar).id).toBe(RecoveryBanner.Halted)
    expect(status.get().text).toBe('System halted.')
    recovery.render({ ...reboot, saveError: 'Save failed.' }, { replay: true })
    expect(status.get().text).toBe('Save failed.')
    expect(bar.banners.at(-1)?.actions.map((action) => action.label)).toEqual(['Retry'])
    expect(calls).toEqual([])
  })

  test('retirement withdraws a failed reset without accepting either answer', () => {
    const { bar, layers, recovery, calls } = setup()
    recovery.render({ phase: Phase.Failed, resetFailed: true })
    const question = only(bar)
    expect(layers.size).toBe(1)
    recovery.render({ phase: Phase.Failed, remedy: Remedy.Unavailable })
    expect(layers.size).toBe(0)
    for (const action of question.actions) run(action)
    expect(calls).toEqual([])
    expect(bar.activeId).toBe(RecoveryBanner.Error)
  })

  test('a failure published while retirement closes a question supersedes the wait', async () => {
    const released: State = { phase: Phase.Failed, remedy: Remedy.Retry, message: 'Released' }
    const { bar, owner, recovery, status } = setup(undefined, () => recovery.render(released))
    const question = owner.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Discard' })
    recovery.booting({ wait: Wait.Retirement, message: 'Waiting' })
    expect(await question).toBe(false)
    expect(released.message).toBe(status.get().text)
    expect(bar.activeId).toBe(RecoveryBanner.Error)
    expect(bar.banners.at(-1)?.actions.map((action) => action.label)).toEqual(['Retry'])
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
    expect(calls).toEqual(['erase'])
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
    const { bar, status, owner, recovery } = setup()
    recovery.render(following())
    expect(bar.activeId).toBe(RecoveryBanner.Following)
    recovery.booting()
    expect(bar.activeId).toBeUndefined()
    expect(status.get().text).toBe('Booting')

    recovery.render(closed({ haltReason: HaltReason.Halt }))
    recovery.resetting()
    expect(bar.activeId).toBeUndefined()

    // A live confirmation is not a recovery banner: progress leaves it alone.
    void owner.request({ id: LiveConfirm.Reset, title: 'Reset?', confirmLabel: 'Reset' })
    recovery.booting()
    expect(bar.activeId).toBe(LiveConfirm.Reset)
    owner.cancelAll()
  })

  test('following another tab is a notice with nothing to act on, not a failure', () => {
    const { bar, status, calls, recovery } = setup()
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
    expect(status.get().text).toBe(FOLLOWING)
    expect(status.get().titleSuffix).toBeUndefined()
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

  test('only an admitted mirror replaces the wait with a writable follower status', () => {
    const { bar, status, recovery } = setup()
    recovery.render(following())
    recovery.following(ShellReadiness.Starting)
    expect(bar.activeId).toBeUndefined()
    expect(status.get().text).toBe('Following another tab · Connecting…')
    recovery.notice('Terminal unavailable')
    recovery.following(ShellReadiness.Ready)
    expect(bar.activeId).toBe(NOTICE)
    expect(status.get().text).toBe('Following another tab · Terminal ready')
    recovery.render(following())
    expect(bar.activeId).toBe(RecoveryBanner.Following)
    expect(status.get().text).toBe(FOLLOWING)
  })

  test('taking over clears the following notice as this tab boots', () => {
    const { bar, status, recovery } = setup()
    recovery.render(following())
    recovery.booting({})
    expect(bar.activeId).toBeUndefined()
    expect(status.get().text).toBe('Booting')
    recovery.live({ phase: Phase.Ready, backend: 'opfs', message: RESTARTED }, ShellReadiness.Ready)
    expect(bar.activeId).toBeUndefined()
    expect(status.get().text).toBe(`${RESTARTED} Ready · /home/user · OPFS`)
  })

  test('a superseded runtime returning through presence shows progress, not a failure', () => {
    const { bar, status, calls, recovery } = setup()
    recovery.render(following())
    recovery.render(closed({ haltReason: HaltReason.Superseded, synced: false }))
    expect(bar.activeId).toBeUndefined()
    expect(status.get().text).toBe('Booting')
    expect(status.get().titleSuffix).toBeUndefined()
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
    const { bar, status, calls, recovery } = setup()
    recovery.render({ phase: Phase.Failed, message: 'Boot failed.', detail: 'OPFS is full.' })
    const banner = only(bar)
    expect(banner).toMatchObject({ id: RecoveryBanner.Error, detail: 'OPFS is full.' })
    expect(status.get().text).toBe('Boot failed.')
    const retry = banner.actions[0]!
    expect(retry.commands).toEqual([BannerCommand.Accept, BannerCommand.Retry])
    retry.onClick()
    expect(calls).toEqual(['reopen'])
  })

  test('a failed reset outlives Escape and detachment, only explicit close settles false', () => {
    const { bar, owner, layers, attach, view, calls, recovery } = setup()
    view.dispose()
    recovery.render({ phase: Phase.Failed, message: 'rm failed', resetFailed: true })
    expect(bar.banners).toEqual([])
    expect(layers.size).toBe(0)
    const next = attach()
    const question = only(bar)
    expect(question.id).toBe(LiveConfirm.RetryReset)
    const [layer] = layers
    expect(layers.delete(layer!)).toBe(true)
    owner.handleLayerDismissed(layer!)
    expect(layers.size).toBe(0)
    const after = bar.banners.at(-1)!
    expect(after.actions.map((a) => a.label)).toEqual(['Close session', 'Retry reset'])
    run(question.actions[0])
    next.dispose()
    attach()
    run(after.actions[1])
    expect(calls).toEqual([])
    const choice = bar.banners.at(-1)!
    run(choice.actions[0])
    run(choice.actions[1])
    expect(calls).toEqual(['close'])
    expect(bar.activeId).toBeUndefined()
  })

  test('ready dismisses recovery banners and leaves a live reset decision to the user', async () => {
    const { bar, status, owner, recovery } = setup()
    recovery.render({ phase: Phase.Failed, message: 'Boot failed.' })
    expect(status.get().titleSuffix).toBe('Error')
    recovery.live({ phase: Phase.Ready, backend: 'opfs' }, ShellReadiness.Ready)
    expect(bar.activeId).toBeUndefined()
    expect(status.get().titleSuffix).toBeUndefined()
    const session: Parameters<typeof bindLiveConfirmations>[0] = {}
    bindLiveConfirmations(session, owner)
    const decision = session.confirmations!.confirmReset(new AbortController().signal)
    recovery.live({ phase: Phase.Ready, backend: 'opfs' }, ShellReadiness.Ready)
    expect(bar.activeId).toBe(LiveConfirm.Reset)
    run(bar.banners.at(-1)!.actions[0])
    expect(await decision).toBe(false)
    expect(bar.activeId).toBeUndefined()
  })

  test('the status says Ready only with a shell to type into', () => {
    const { status, recovery } = setup()
    const state: State = { phase: Phase.Ready, backend: 'opfs', message: 'Home reset.' }
    recovery.live(state, ShellReadiness.Starting)
    expect(status.get().text).toBe('Home reset. Starting shell…')
    recovery.live(state, ShellReadiness.Ended)
    expect(status.get().text).toBe('Home reset. Shell ended')
    recovery.live(state, ShellReadiness.Ready)
    expect(status.get().text).toBe('Home reset. Ready · /home/user · OPFS')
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

  test('advice about a shell that cannot start stays until one starts', () => {
    const { bar, recovery } = setup()
    const state: State = { phase: Phase.Ready, bootId: 1 }
    const advise = (message: string) => recovery.notice(message, { untilShell: true })
    advise('Check your connection.')
    advise('Reload the page.')
    expect(bar.banners.at(-1)!.title).toBe('Reload the page.')
    // Input opens after a while even if no shell started.
    recovery.live(state, ShellReadiness.Ready)
    expect(bar.activeId).toBe(NOTICE)
    recovery.shellStarted()
    expect(bar.activeId).toBeUndefined()

    advise('Reload the page.')
    run(bar.banners.at(-1)!.actions[0])
    expect(bar.activeId).toBeUndefined()
    advise('Reload the page.')
    expect(bar.activeId).toBe(NOTICE)

    recovery.notice(RESTARTED)
    recovery.shellStarted()
    expect(bar.activeId).toBe(NOTICE)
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
  const { bar, owner, recovery, view, attach, calls } = setup()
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
  return { bar, owner, recovery, shown, attempts, saving, session, view, attach, calls }
}

test('detaching declines a live question and restores only the current notice and update actions', async () => {
  const { owner, recovery, shown, session, view, attach, attempts, saving } = offerFixture()
  recovery.offer(session, 'New image')
  const staleSave = shown().actions[1]
  recovery.notice('Input queue full')
  const staleDismiss = shown().actions[0]
  const decision = owner.request({
    id: LiveConfirm.Clean,
    title: 'Discard edits?',
    confirmLabel: 'Discard',
  })
  const staleConfirm = shown().actions[1]
  view.dispose()
  expect(await decision).toBe(false)
  const replacement = attach()
  run(staleConfirm)
  run(staleDismiss)
  expect(shown().title).toBe('Input queue full')
  run(shown().actions[0])
  expect(shown().actions[1]?.label).toBe('Save and reload')
  run(staleSave)
  expect(attempts).toEqual([])
  run(shown().actions[1])
  expect(attempts).toEqual([session.state.bootId!])
  saving.resolve()
  replacement.dispose()
})

test('retired update and Retry callbacks stay inert after release with identical text', () => {
  const { recovery, shown, session, attempts, calls } = offerFixture()
  recovery.offer(session, 'New image')
  const save = shown().actions[1]
  const retry: State = { phase: Phase.Failed, remedy: Remedy.Retry, message: 'Stop failed' }
  recovery.render(retry)
  const previous = shown().actions[0]
  recovery.render({ ...retry, remedy: Remedy.Unavailable })
  run(save)
  run(previous)
  expect(shown().actions).toEqual([])
  recovery.render({ ...retry })
  run(save)
  run(previous)
  expect(attempts).toEqual([])
  expect(calls).toEqual([])
  run(shown().actions[0])
  expect(calls).toEqual(['reopen'])
})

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
  const { recovery, session, shown, attempts, saving, view, attach } = offerFixture()
  recovery.offer(session, 'Could not load')
  const accept = shown().actions[1]
  run(accept)
  view.dispose()
  attach()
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

test('a replacement failure delivered during status cannot inherit the old remedy', () => {
  const { recovery, status, bar, calls } = setup()
  const controller = new AbortController()
  status.subscribe(({ text }) => {
    if (text !== 'Damaged') return
    recovery.render({ phase: Phase.Failed, message: 'Unavailable', remedy: Remedy.Retry })
  }, controller.signal)
  recovery.render({ phase: Phase.Failed, message: 'Damaged', remedy: Remedy.EraseWorkspace })
  const current = only(bar)
  expect(current.title).toBe('Unavailable')
  expect(current.actions.map((action) => action.label)).toEqual(['Retry'])
  run(current.actions[0])
  expect(calls).toEqual(['reopen'])
  controller.abort()
})

test('RecoveryBanner.Halted renders only Boot/Reboot when openBootMenu is omitted', () => {
  const cases = [
    [closed({ haltReason: HaltReason.PowerOff }), 'Boot'],
    [closed({ haltReason: HaltReason.Halt }), 'Boot'],
    [closed({ haltReason: HaltReason.InitExited, message: 'Kernel panic: init exited' }), 'Reboot'],
  ] as const
  for (const [state, label] of cases) {
    const { bar, recovery } = setup()
    recovery.render(state)
    const banner = only(bar)
    expect(banner.id).toBe(RecoveryBanner.Halted)
    expect(banner.actions).toHaveLength(1)
    expect(banner.actions[0]).toMatchObject({
      label,
      primary: true,
      commands: [BannerCommand.Accept],
    })
  }
})

test('RecoveryBanner.Halted appends secondary Boot menu without touching RecoveryBanner.Error', () => {
  let opened = 0
  const { bar, recovery, calls } = setup(undefined, undefined, () => {
    opened++
  })

  recovery.render(closed({ haltReason: HaltReason.PowerOff }))
  const halted = only(bar)
  expect(halted.id).toBe(RecoveryBanner.Halted)
  expect(halted.actions.map((action) => action.label)).toEqual(['Boot', 'Boot menu'])
  expect(halted.actions[0]).toMatchObject({
    label: 'Boot',
    primary: true,
    commands: [BannerCommand.Accept],
  })
  expect(halted.actions[1]!.primary).toBeUndefined()
  expect(halted.actions[1]!.commands).toBeUndefined()
  run(halted.actions[1])
  expect(opened).toBe(1)
  expect(calls).toEqual([])

  recovery.render(
    closed({ haltReason: HaltReason.InitExited, message: 'Kernel panic: init exited' }),
  )
  const initExited = bar.banners.at(-1)!
  expect(initExited.id).toBe(RecoveryBanner.Halted)
  expect(initExited.actions.map((action) => action.label)).toEqual(['Reboot', 'Boot menu'])
  run(initExited.actions[1])
  expect(opened).toBe(2)

  // RecoveryBanner.Error must never gain a Boot menu button.
  recovery.render({ phase: Phase.Failed, remedy: Remedy.Retry, message: 'Storage failed.' })
  const error = bar.banners.at(-1)!
  expect(error.id).toBe(RecoveryBanner.Error)
  expect(error.actions.map((action) => action.label)).toEqual(['Retry'])
})
