import { describe, expect, test } from 'bun:test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { HaltReason, Phase, Remedy, Wait, type State } from '../../src/session/state'
import {
  BannerCommand,
  type BannerAction,
  type BannerCommandValue,
  type BannerOptions,
  type ConfirmBar,
  type ConfirmRequestOptions,
} from '../../src/ui/confirm-bar'
import { LiveConfirm, Recovery, RecoveryBanner, StatusLine } from '../../src/ui/recovery'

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

  dismissBanner(id?: string): void {
    if (id === undefined || id === this.activeId) this.activeId = undefined
  }

  request(options: ConfirmRequestOptions): Promise<boolean> {
    this.requests.push(options)
    this.activeId = options.id
    return new Promise((resolve) => {
      this.answer = resolve
    })
  }
}

function setup() {
  const bar = new BarSpy()
  const doc = { title: '' }
  const statusEl = { textContent: '', ownerDocument: doc } as unknown as HTMLElement
  const calls: string[] = []
  const recovery = new Recovery(bar as unknown as ConfirmBar, new StatusLine(statusEl), {
    reopen: () => calls.push('reopen'),
    takeOver: () => calls.push('takeover'),
    eraseWorkspace: () => calls.push('erase'),
    settleFailedReset: async (retry) => {
      calls.push(retry ? 'retry-reset' : 'close')
    },
    report: (message) => calls.push(`report:${message}`),
  })
  return { bar, doc, statusEl, calls, recovery }
}

const closed = (fields: Partial<State>): State => ({ phase: Phase.Closed, ...fields })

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

  test('a damaged workspace offers erase as a button beside Retry; other failures only retry', () => {
    const { bar, calls, recovery } = setup()
    recovery.render({
      phase: Phase.Failed,
      code: VfsErrorCode.CorruptDisk,
      remedy: Remedy.EraseWorkspace,
      message: 'The Waffle OS workspace is damaged. Erase it to start again.',
    })
    const banner = only(bar)
    expect(banner.id).toBe(RecoveryBanner.Error)
    const [retry, erase] = banner.actions
    expect(retry).toMatchObject({
      label: 'Retry',
      commands: [BannerCommand.Accept, BannerCommand.Retry],
    })
    expect(retry!.primary).toBe(false)
    expect(erase).toMatchObject({ label: 'Erase workspace', danger: true })
    // Erasing cannot be undone, so no key runs it.
    expect(erase!.commands).toBeUndefined()
    run(erase)
    run(retry)
    expect(calls).toEqual(['erase', 'reopen'])

    recovery.render({ phase: Phase.Failed, remedy: Remedy.Retry, message: 'Storage failed.' })
    expect(bar.banners.at(-1)!.actions.map((action) => action.label)).toEqual(['Retry'])
  })

  test('a boot the session starts by itself clears a recovery banner it no longer needs', () => {
    const { bar, statusEl, recovery } = setup()
    recovery.render({ phase: Phase.Busy })
    expect(bar.activeId).toBe(RecoveryBanner.Busy)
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

  test('busy shows one focused banner whose keys retry or take over', () => {
    const { bar, doc, calls, recovery } = setup()
    recovery.render({ phase: Phase.Busy })
    const banner = only(bar)
    expect(banner.id).toBe(RecoveryBanner.Busy)
    expect(banner.takeFocus).toBe(true)
    expect(doc.title).toBe('Waffle OS · Busy')
    const byCommand = (command: BannerCommandValue) =>
      banner.actions.find((action) => action.commands?.includes(command))
    run(byCommand(BannerCommand.TakeOver))
    run(byCommand(BannerCommand.Retry))
    expect(calls).toEqual(['takeover', 'reopen'])
  })

  test('halts, releases and lost ownership each offer Enter to boot or reopen', () => {
    const cases = [
      { state: closed({ haltReason: HaltReason.Halt }), id: RecoveryBanner.Halted },
      { state: closed({ haltReason: HaltReason.PowerOff }), id: RecoveryBanner.Halted },
      { state: closed({ haltReason: HaltReason.Released }), id: RecoveryBanner.Released },
      { state: closed({ ownershipLost: true }), id: RecoveryBanner.Paused },
      {
        state: closed({ haltReason: HaltReason.InitExited, message: 'Kernel panic: init exited' }),
        id: RecoveryBanner.Halted,
      },
    ]
    for (const { state, id } of cases) {
      const { bar, calls, recovery } = setup()
      recovery.render(state)
      const banner = only(bar)
      expect(banner.id).toBe(id)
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
    recovery.render({ phase: Phase.Busy })
    recovery.ready({ phase: Phase.Ready, backend: 'opfs' })
    expect(bar.activeId).toBeUndefined()
    expect(doc.title).toBe('Waffle OS')
    bar.showBanner({
      id: LiveConfirm.Release,
      title: 'Another tab requested /home/user.',
      actions: [],
    })
    recovery.ready({ phase: Phase.Ready, backend: 'opfs' })
    expect(bar.activeId).toBe(LiveConfirm.Release)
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
