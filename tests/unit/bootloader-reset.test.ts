import { describe, expect, test } from 'bun:test'
import {
  BootDataset,
  BootKey,
  BootView,
  ResetAction,
  type BootSession,
  type BootSessionContext,
} from '../../src/bootloader/contract'
import { mountBootMenu } from '../../src/bootloader/menu'
import { navigatePostResetBoot, PostResetCloseError } from '../../src/bootloader/reset'
import { ResetKeyAction, resolveResetKey } from '../../src/bootloader/reset-view'
import { FailedLoad, type ObserveLoad } from '../../src/session/load'
import {
  Phase,
  Remedy,
  ResetOutcomeKind,
  Wait,
  type ResetOutcome,
  type State,
} from '../../src/session/state'
import { SHELL_QUERY_PARAM } from '../../src/ui/shell/mode'
import { ShellMode, type ShellModeValue } from '../../src/shell-mode'
import {
  allText,
  collectButtons,
  expectConsoleAnnouncement,
  flushMicrotasks,
  pressKey,
  slowBootLoad,
  TEST_FIRMWARE,
} from './fixtures/bootloader'
import { FakeDocument, type FakeElement } from './wm/fake-dom'

class FakeBootSession implements BootSession {
  state: State = { phase: Phase.Closed }
  onChange?: (state: State) => void
  observeLoad?: ObserveLoad

  resetCalls = 0
  eraseCalls: ({ readonly boot?: boolean } | undefined)[] = []
  closeCalls = 0
  startFreshCalls = 0
  reloadUpdateStates: State[] = []

  nextReset: () => Promise<ResetOutcome> = async () => {
    this.state = { phase: Phase.Closed, synced: true }
    return { kind: ResetOutcomeKind.Reset, state: this.state }
  }
  nextErase: (options?: { readonly boot?: boolean }) => Promise<void> = async () => {
    this.state = { phase: Phase.Closed, synced: true }
  }
  nextClose: () => Promise<void> = async () => {
    this.state = { phase: Phase.Closed, synced: true }
  }
  nextStartFresh: () => Promise<void> = async () => {}
  nextReloadUpdate: (state: State) => Promise<void> = async () => {}

  emit(state: State): void {
    this.state = state
    this.onChange?.(state)
  }

  async resetOfflineHome(): Promise<ResetOutcome> {
    this.resetCalls++
    const before = this.state
    const outcome = await this.nextReset()
    if (this.state === before && outcome.kind === ResetOutcomeKind.Failed) {
      this.state = outcome.state
    }
    return outcome
  }

  eraseWorkspace(options?: { readonly boot?: boolean }): Promise<void> {
    this.eraseCalls.push(options)
    return this.nextErase(options)
  }

  close(): Promise<void> {
    this.closeCalls++
    return this.nextClose()
  }

  startFresh(): Promise<void> {
    this.startFreshCalls++
    return this.nextStartFresh()
  }

  reloadUpdate(state: State): Promise<void> {
    this.reloadUpdateStates.push(state)
    return this.nextReloadUpdate(state)
  }
}

function findAction(root: FakeElement, action: string): FakeElement | null {
  return root.findFirst((el) => el.dataset[BootDataset.Action] === action)
}

function checkConsoleHandoff(root: FakeElement, doc: FakeDocument) {
  const buttons = collectButtons(root)
  const status = root.findFirst((el) => el.classList.contains('boot-status'))!
  findAction(root, ResetAction.BootConsole)!.click()
  expect(root.dataset[BootDataset.Busy]).toBe('true')
  expect(root.dataset[BootDataset.View]).toBe(BootView.Reset)
  expect(allText(root)).toContain('WORKSPACE READY')
  expect(root.findFirst((el) => el.classList.contains('wos-tui-loader'))).toBeNull()
  expectConsoleAnnouncement(status)
  expect(buttons).toHaveLength(3)
  for (const button of buttons) {
    expect(root.contains(button)).toBe(true)
    expect(button.disabled).toBe(true)
  }
  expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(false)
  findAction(root, ResetAction.BootDesktop)!.click()
  findAction(root, ResetAction.Back)!.click()
  expect(root.dataset[BootDataset.View]).toBe(BootView.Reset)
  return status
}

function assertDigitsDisabled(doc: FakeDocument): void {
  for (const digit of [BootKey.One, BootKey.Two, BootKey.Three, BootKey.Four]) {
    expect(pressKey(doc, digit).defaultPrevented).toBe(false)
  }
}

async function openAndConfirm(
  session: FakeBootSession,
  extra: Parameters<typeof mountMenuWithReset>[0] = {},
) {
  const ctx = mountMenuWithReset({ session, ...extra })
  pressKey(ctx.doc, BootKey.Four)
  findAction(ctx.root, ResetAction.Confirm)!.click()
  await flushMicrotasks()
  return ctx
}

function mountMenuWithReset(
  options: {
    session?: FakeBootSession
    loadSession?: (signal?: AbortSignal) => Promise<BootSession>
    observeLoad?: ObserveLoad
    onBoot?: (mode: ShellModeValue, context: BootSessionContext) => Promise<void>
    onStaleLoad?: (detail: string) => void
  } = {},
) {
  const doc = new FakeDocument()
  const root = doc.createElement('section')
  doc.body.append(root)
  const session = options.session ?? new FakeBootSession()
  const bootCalls: { mode: ShellModeValue; context: BootSessionContext }[] = []
  const staleDetails: string[] = []
  let loadCount = 0
  const observeLoad: ObserveLoad = options.observeLoad ?? (async (_owner, load) => load())

  const handle = mountBootMenu({
    root: root as unknown as HTMLElement,
    defaultMode: ShellMode.Desktop,
    firmware: TEST_FIRMWARE,
    observeLoad,
    loadSession:
      options.loadSession ??
      (async () => {
        loadCount++
        return session
      }),
    onBoot:
      options.onBoot ??
      (async (mode, context) => {
        bootCalls.push({ mode, context })
      }),
    onStaleLoad:
      options.onStaleLoad ??
      ((detail) => {
        staleDetails.push(detail)
      }),
  })

  return {
    doc,
    root,
    session,
    observeLoad,
    bootCalls,
    staleDetails,
    getLoadCount: () => loadCount,
    handle,
  }
}

function createNavHarness() {
  let remembered = 0
  let navigated = 0
  const boot = (mode: ShellModeValue, session: Pick<BootSession, 'state' | 'close'> | null) =>
    navigatePostResetBoot({
      mode,
      session,
      rememberMode: () => {
        remembered++
        return true
      },
      shellParam: SHELL_QUERY_PARAM,
      href: 'https://waffleos.dev/?boot=menu',
      assign: () => {
        navigated++
      },
      reload: () => {
        navigated++
      },
      navigate: async (action) => {
        action()
        return new Promise<never>(() => {})
      },
    })
  return {
    boot,
    onBoot: (mode: ShellModeValue, context: BootSessionContext) => boot(mode, context.session),
    getRemembered: () => remembered,
    getNavigated: () => navigated,
  }
}

describe('Reset workspace sub-view', () => {
  test('resolveResetKey only allows Escape when unlocked and disables 1-4 digit keys', () => {
    expect(resolveResetKey(BootKey.Escape, true)).toBe(ResetKeyAction.Back)
    expect(resolveResetKey(BootKey.Escape, false)).toBeNull()
    expect(resolveResetKey(BootKey.One, true)).toBeNull()
    expect(resolveResetKey(BootKey.Two, true)).toBeNull()
    expect(resolveResetKey(BootKey.Three, true)).toBeNull()
    expect(resolveResetKey(BootKey.Four, true)).toBeNull()
    expect(resolveResetKey(BootKey.Enter, true)).toBeNull()
  })

  test('confirm view focuses Cancel by default, never autofocuses Reset, disables 1-4, and Cancel keeps sessionTouched=false', async () => {
    const { doc, root, bootCalls, getLoadCount, handle } = mountMenuWithReset()

    pressKey(doc, BootKey.Four)
    expect(root.dataset[BootDataset.View]).toBe(BootView.Reset)
    expect(root.findFirst((el) => el.tagName === 'H2')?.textContent).toBe('CONFIRM WORKSPACE RESET')
    expect(allText(root)).not.toContain('WAFFLE OS FIRMWARE')
    expect(allText(root)).not.toContain('ABI')
    expect(allText(root)).toContain(
      'Deletes all files in /home/user. Installed system programs stay intact. Site data is never cleared.',
    )

    const cancelBtn = findAction(root, ResetAction.Cancel)!
    const confirmBtn = findAction(root, ResetAction.Confirm)!
    expect(cancelBtn).not.toBeNull()
    expect(confirmBtn).not.toBeNull()
    expect(cancelBtn.classList.contains('wos-tui-btn-danger')).toBe(false)
    expect(cancelBtn.attributes.get('aria-keyshortcuts')).toBe(BootKey.Escape)
    expect(confirmBtn.parentElement?.parentElement?.className).toBe('boot-bottombar')
    expect(confirmBtn.classList.contains('wos-tui-btn-danger')).toBe(true)
    expect(doc.activeElement).toBe(cancelBtn)
    expect(doc.activeElement).not.toBe(confirmBtn)

    // Digit keys 1-4 are disabled inside Reset sub-view.
    assertDigitsDisabled(doc)
    expect(getLoadCount()).toBe(0)
    expect(bootCalls).toEqual([])

    // Cancel returns to root menu with focus on [4] Reset workspace and untouched session.
    cancelBtn.click()
    expect(root.dataset[BootDataset.View]).toBe(BootView.Root)
    expect(getLoadCount()).toBe(0)

    pressKey(doc, BootKey.Two)
    await flushMicrotasks()
    expect(bootCalls).toEqual([
      { mode: ShellMode.Console, context: { sessionTouched: false, session: null } },
    ])

    handle.dispose()
  })

  test('healthy reset renders Wait.* progress, locks Esc while in flight, wires observeLoad/onChange, and hands off sessionTouched=true', async () => {
    const deferred = Promise.withResolvers<ResetOutcome>()
    const session = new FakeBootSession()
    session.nextReset = () => deferred.promise

    const { doc, root, observeLoad, bootCalls, handle } = mountMenuWithReset({ session })

    pressKey(doc, BootKey.Four)
    findAction(root, ResetAction.Confirm)!.click()
    await flushMicrotasks()

    expect(session.resetCalls).toBe(1)
    expect(session.observeLoad).toBe(observeLoad)
    expect(session.onChange).toBeDefined()
    expect(collectButtons(root)).toHaveLength(0)
    expect(root.findFirst((el) => el.classList.contains('wos-tui-loader'))).not.toBeNull()

    // Esc is locked while in flight.
    expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(false)
    expect(root.dataset[BootDataset.View]).toBe(BootView.Reset)

    // Wait.* transitions update the progress text live.
    const waits: readonly [Wait, string][] = [
      [Wait.Retirement, 'Waiting for the previous session to close.'],
      [Wait.StorageHandoff, 'Waiting for OPFS handles to close.'],
      [Wait.PreviousOwner, 'Waiting for previous owner.'],
      [Wait.SuspendedLeader, 'Waiting for suspended leader.'],
    ]
    for (const [wait, message] of waits) {
      session.emit({ phase: Phase.Booting, wait, message })
      expect(allText(root)).toContain(message)
    }

    // Settle with ResetOutcomeKind.Reset.
    deferred.resolve({
      kind: ResetOutcomeKind.Reset,
      state: { phase: Phase.Closed, synced: true },
    })
    await flushMicrotasks()

    expect(allText(root)).toContain('OK: /home/user reset.')
    const bootDesktopBtn = findAction(root, ResetAction.BootDesktop)!
    const bootConsoleBtn = findAction(root, ResetAction.BootConsole)!
    const backBtn = findAction(root, ResetAction.Back)!
    expect(bootDesktopBtn).not.toBeNull()
    expect(bootConsoleBtn).not.toBeNull()
    expect(backBtn).not.toBeNull()

    // onChange and observeLoad remain attached while still inside Reset sub-view.
    expect(session.onChange).toBeDefined()
    expect(session.observeLoad).toBe(observeLoad)

    // Returning to root menu via Esc detaches callbacks and preserves sessionTouched=true for root boots.
    expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(true)
    expect(root.dataset[BootDataset.View]).toBe(BootView.Root)
    expect(session.onChange).toBeUndefined()
    expect(session.observeLoad).toBeUndefined()

    pressKey(doc, BootKey.One)
    await flushMicrotasks()
    expect(bootCalls).toEqual([
      { mode: ShellMode.Desktop, context: { sessionTouched: true, session } },
    ])

    handle.dispose()
  })

  test('ResetDone holds the Console choice and restores controls if navigation is refused', async () => {
    const navigation = Promise.withResolvers<void>()
    const bootModes: ShellModeValue[] = []
    const { doc, root, handle } = await openAndConfirm(new FakeBootSession(), {
      onBoot: (mode) => {
        bootModes.push(mode)
        return mode === ShellMode.Console ? navigation.promise : Promise.resolve()
      },
    })

    const status = checkConsoleHandoff(root, doc)
    await flushMicrotasks()
    expect(allText(root)).toContain('OK: /home/user reset.')
    expect(bootModes).toEqual([ShellMode.Console])
    navigation.reject(new Error('The page did not reload. Reload it yourself.'))
    await flushMicrotasks()
    expect(root.dataset[BootDataset.Busy]).toBeUndefined()
    expect(status.classList.contains('sr-only')).toBe(false)
    expect(status.dataset[BootDataset.Error]).toBe('true')
    expect(allText(root)).not.toContain('Starting /dev/console...')
    expect(allText(root)).toContain('Boot failed: The page did not reload. Reload it yourself.')
    expect(collectButtons(root).every((button) => !button.disabled)).toBe(true)
    expect(findAction(root, ResetAction.BootConsole)).not.toBeNull()
    expect(findAction(root, ResetAction.Back)).not.toBeNull()

    // Retrying works cleanly after refused navigation.
    findAction(root, ResetAction.BootDesktop)!.click()
    await flushMicrotasks()
    expect(bootModes).toEqual([ShellMode.Console, ShellMode.Desktop])
    expect(allText(root)).toContain('Starting Desktop...')
    expect(root.findFirst((el) => el.classList.contains('wos-tui-loader'))).not.toBeNull()

    handle.dispose()
  })

  test('Following outcome renders warning and ignores late queued Announcer Phase.Closed microtasks', async () => {
    const session = new FakeBootSession()
    session.nextReset = async () => ({
      kind: ResetOutcomeKind.Following,
      state: { phase: Phase.Following, message: 'Waffle OS is running in another tab.' },
    })

    const { doc, root, handle } = mountMenuWithReset({ session })

    pressKey(doc, BootKey.Four)
    findAction(root, ResetAction.Confirm)!.click()
    await flushMicrotasks()

    const expected =
      "Waffle OS is running in another tab. Close other tabs or run 'reset' inside the running shell."
    expect(allText(root)).toContain(expected)
    expect(findAction(root, ResetAction.Back)).not.toBeNull()

    // Late queued Announcer Phase.Closed notification must NOT overwrite Following!
    session.emit({ phase: Phase.Closed, synced: true })
    await flushMicrotasks()
    expect(allText(root)).toContain(expected)
    expect(findAction(root, ResetAction.Back)).not.toBeNull()

    handle.dispose()
  })

  test('Remedy.EraseWorkspace focuses Back by default and explicit Erase calls eraseWorkspace({ boot: false })', async () => {
    const session = new FakeBootSession()
    session.nextReset = async () => ({
      kind: ResetOutcomeKind.Failed,
      state: {
        phase: Phase.Failed,
        remedy: Remedy.EraseWorkspace,
        message: 'The workspace disk is corrupted.',
        detail: 'Bad magic header',
      },
    })

    const { doc, root, handle } = await openAndConfirm(session)

    expect(allText(root)).toContain('The workspace disk is corrupted.')
    expect(allText(root)).toContain('Bad magic header')
    const backBtn = findAction(root, ResetAction.Back)!
    const eraseBtn = findAction(root, ResetAction.Erase)!
    expect(eraseBtn.classList.contains('wos-tui-btn-danger')).toBe(true)
    expect(doc.activeElement).toBe(backBtn)
    expect(doc.activeElement).not.toBe(eraseBtn)

    const eraseDeferred = Promise.withResolvers<void>()
    session.nextErase = () => eraseDeferred.promise
    eraseBtn.click()
    await flushMicrotasks()

    expect(session.eraseCalls).toEqual([{ boot: false }])
    expect(root.findFirst((el) => el.classList.contains('wos-tui-loader'))).not.toBeNull()
    expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(false)
    expect(findAction(root, ResetAction.Back)).toBeNull()

    session.state = { phase: Phase.Closed, synced: true }
    eraseDeferred.resolve()
    await flushMicrotasks()

    expect(allText(root)).toContain('OK: Damaged workspace erased.')
    expect(findAction(root, ResetAction.BootDesktop)).not.toBeNull()
    expect(findAction(root, ResetAction.BootConsole)).not.toBeNull()
    expect(findAction(root, ResetAction.Back)).not.toBeNull()
    checkConsoleHandoff(root, doc)
    expect(allText(root)).toContain('OK: Damaged workspace erased.')

    handle.dispose()
  })

  test('resetFailed locks Esc/Back, supports Retry reset and Close session, and reacts to external retirement', async () => {
    // Path 1: Retry reset succeeds.
    const retrySession = new FakeBootSession()
    let failFirst = true
    retrySession.nextReset = async () => {
      if (failFirst) {
        failFirst = false
        return {
          kind: ResetOutcomeKind.Failed,
          state: {
            phase: Phase.Failed,
            resetFailed: true,
            message: 'Home may be partially removed.',
            detail: 'EIO during unlink',
          },
        }
      }
      return { kind: ResetOutcomeKind.Reset, state: { phase: Phase.Closed, synced: true } }
    }

    const first = mountMenuWithReset({ session: retrySession })
    pressKey(first.doc, BootKey.Four)
    findAction(first.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()

    expect(allText(first.root)).toContain('Home may be partially removed.')
    expect(allText(first.root)).toContain('EIO during unlink')
    expect(findAction(first.root, ResetAction.Back)).toBeNull()
    expect(pressKey(first.doc, BootKey.Escape).defaultPrevented).toBe(false)
    expect(findAction(first.root, ResetAction.Retry)).not.toBeNull()
    expect(findAction(first.root, ResetAction.CloseSession)).not.toBeNull()

    findAction(first.root, ResetAction.Retry)!.click()
    await flushMicrotasks()
    expect(retrySession.resetCalls).toBe(2)
    expect(allText(first.root)).toContain('OK: /home/user reset.')
    first.handle.dispose()

    // Path 2: Close session releases lock.
    const closeSession = new FakeBootSession()
    closeSession.nextReset = async () => ({
      kind: ResetOutcomeKind.Failed,
      state: { phase: Phase.Failed, resetFailed: true, message: 'Partial unlink.' },
    })
    const second = mountMenuWithReset({ session: closeSession })
    pressKey(second.doc, BootKey.Four)
    findAction(second.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()

    findAction(second.root, ResetAction.CloseSession)!.click()
    await flushMicrotasks()
    expect(closeSession.closeCalls).toBe(1)
    expect(findAction(second.root, ResetAction.Back)).not.toBeNull()
    expect(pressKey(second.doc, BootKey.Escape).defaultPrevented).toBe(true)
    expect(second.root.dataset[BootDataset.View]).toBe(BootView.Root)
    second.handle.dispose()

    // Path 3: External retirement while settled in resetFailed updates state and unlocks Back.
    const retireSession = new FakeBootSession()
    retireSession.nextReset = async () => ({
      kind: ResetOutcomeKind.Failed,
      state: { phase: Phase.Failed, resetFailed: true, message: 'Partial unlink.' },
    })
    const third = mountMenuWithReset({ session: retireSession })
    pressKey(third.doc, BootKey.Four)
    findAction(third.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    expect(findAction(third.root, ResetAction.Back)).toBeNull()

    // While closing is true, keep locked.
    retireSession.emit({ phase: Phase.Closed, closing: true })
    expect(findAction(third.root, ResetAction.Back)).toBeNull()

    // External settlement without resetFailed/closing unlocks Retry & Back.
    retireSession.emit({
      phase: Phase.Failed,
      remedy: Remedy.Retry,
      message: 'Ownership lost. Retry the reset.',
    })
    expect(allText(third.root)).toContain('Ownership lost. Retry the reset.')
    expect(findAction(third.root, ResetAction.Retry)).not.toBeNull()
    expect(findAction(third.root, ResetAction.Back)).not.toBeNull()
    expect(pressKey(third.doc, BootKey.Escape).defaultPrevented).toBe(true)
    third.handle.dispose()
  })

  test('Remedy.Unavailable offers zero actions and locks Esc until release delivers Remedy.Retry', async () => {
    const session = new FakeBootSession()
    session.nextReset = async () => ({
      kind: ResetOutcomeKind.Failed,
      state: {
        phase: Phase.Failed,
        remedy: Remedy.Unavailable,
        message: 'Waiting for the previous session to close.',
        detail: 'Held owner',
      },
    })

    const { doc, root, handle } = await openAndConfirm(session)

    expect(allText(root)).toContain('Waiting for the previous session to close.')
    expect(allText(root)).toContain('Held owner')
    expect(collectButtons(root)).toHaveLength(0)
    expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(false)

    // Updated Unavailable message (e.g. Held -> Retained) updates text while staying locked.
    session.emit({
      phase: Phase.Failed,
      remedy: Remedy.Unavailable,
      message: 'Close this tab and open Waffle OS in a new tab.',
      detail: 'Retained owner',
    })
    expect(allText(root)).toContain('Close this tab and open Waffle OS in a new tab.')
    expect(collectButtons(root)).toHaveLength(0)
    expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(false)

    // Release delivers Remedy.Retry -> unlocks Retry reset, Back to menu, and Esc!
    session.emit({
      phase: Phase.Failed,
      remedy: Remedy.Retry,
      message: 'The previous session ended.',
      detail: 'Held owner',
    })
    expect(allText(root)).toContain('The previous session ended.')
    expect(findAction(root, ResetAction.Retry)).not.toBeNull()
    expect(findAction(root, ResetAction.Back)).not.toBeNull()
    expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(true)
    expect(root.dataset[BootDataset.View]).toBe(BootView.Root)

    handle.dispose()
  })

  test('maps Remedy.StartFresh, Remedy.Reload, and Remedy.Retry to exact Session calls', async () => {
    // StartFresh
    const freshSession = new FakeBootSession()
    freshSession.nextReset = async () => ({
      kind: ResetOutcomeKind.Failed,
      state: {
        phase: Phase.Failed,
        remedy: Remedy.StartFresh,
        message: 'Site data was cleared.',
      },
    })
    const fresh = mountMenuWithReset({ session: freshSession })
    pressKey(fresh.doc, BootKey.Four)
    findAction(fresh.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    findAction(fresh.root, ResetAction.StartFresh)!.click()
    await flushMicrotasks()
    expect(freshSession.startFreshCalls).toBe(1)
    fresh.handle.dispose()

    // Reload
    const reloadSession = new FakeBootSession()
    const reloadState: State = {
      phase: Phase.Failed,
      remedy: Remedy.Reload,
      message: 'App updated.',
    }
    reloadSession.nextReset = async () => ({ kind: ResetOutcomeKind.Failed, state: reloadState })
    const reload = mountMenuWithReset({ session: reloadSession })
    pressKey(reload.doc, BootKey.Four)
    findAction(reload.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    findAction(reload.root, ResetAction.Reload)!.click()
    await flushMicrotasks()
    expect(reloadSession.reloadUpdateStates).toEqual([reloadState])
    reload.handle.dispose()

    // Retry
    const retrySession = new FakeBootSession()
    retrySession.nextReset = async () => ({
      kind: ResetOutcomeKind.Failed,
      state: {
        phase: Phase.Failed,
        remedy: Remedy.Retry,
        message: 'Temporary storage lock.',
      },
    })
    const retry = mountMenuWithReset({ session: retrySession })
    pressKey(retry.doc, BootKey.Four)
    findAction(retry.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    findAction(retry.root, ResetAction.Retry)!.click()
    await flushMicrotasks()
    expect(retrySession.resetCalls).toBe(2)
    retry.handle.dispose()
  })

  test('early runtime release delivering Retry before resetOfflineHome settles unlocks Reset instead of locking Unavailable', async () => {
    const unavailableState: State = {
      phase: Phase.Failed,
      remedy: Remedy.Unavailable,
      message: 'Close this tab and open Waffle OS in a new tab.',
      detail: 'Held owner during fs.ready',
    }
    const releasedState: State = {
      phase: Phase.Failed,
      remedy: Remedy.Retry,
      message: 'The previous session ended.',
    }
    const deferred = Promise.withResolvers<ResetOutcome>()
    const session = new FakeBootSession()
    session.nextReset = () => deferred.promise

    const { doc, root, handle } = mountMenuWithReset({ session })
    pressKey(doc, BootKey.Four)
    findAction(root, ResetAction.Confirm)!.click()
    await flushMicrotasks()

    // While resetOfflineHome is still inFlight, owner retention fires Unavailable and releases
    // into Retry before the older Failed(Unavailable) outcome resolves.
    session.emit(unavailableState)
    session.emit(releasedState)
    deferred.resolve({ kind: ResetOutcomeKind.Failed, state: unavailableState })
    await flushMicrotasks()

    expect(allText(root)).toContain('The previous session ended.')
    expect(findAction(root, ResetAction.Retry)).not.toBeNull()
    expect(findAction(root, ResetAction.Back)).not.toBeNull()

    // Esc is unlocked and returns to the root menu cleanly.
    const esc = pressKey(doc, BootKey.Escape)
    expect(esc.defaultPrevented).toBe(true)
    expect(root.dataset[BootDataset.View]).toBe(BootView.Root)
    handle.dispose()
  })

  test('repeated Enter and Space keydowns are prevented before native button activation across Reset and Root', async () => {
    const session = new FakeBootSession()
    const { doc, root, bootCalls, handle } = await openAndConfirm(session)

    // After ResetDone settles, Boot Desktop is focused; repeated Enter/Space must be suppressed.
    const bootBtn = findAction(root, ResetAction.BootDesktop)!
    expect(doc.activeElement).toBe(bootBtn)
    expect(pressKey(doc, BootKey.Enter, { repeat: true }).defaultPrevented).toBe(true)
    expect(pressKey(doc, BootKey.Space, { repeat: true }).defaultPrevented).toBe(true)
    expect(bootCalls).toEqual([])

    // In root menu, repeated Enter/Space/digit activations are also suppressed.
    findAction(root, ResetAction.Back)!.click()
    expect(root.dataset[BootDataset.View]).toBe(BootView.Root)
    expect(pressKey(doc, BootKey.Enter, { repeat: true }).defaultPrevented).toBe(true)
    expect(pressKey(doc, BootKey.One, { repeat: true }).defaultPrevented).toBe(true)
    expect(bootCalls).toEqual([])
    handle.dispose()
  })

  test('boot from Root and Reset stays safe on resolved close errors and locks retained owners until release', async () => {
    // 1. Partial reset -> Close session resolves with disposal error -> Back -> Root boot
    const errorSession = new FakeBootSession()
    const closeErrorState: State = {
      phase: Phase.Closed,
      message: 'Could not close the workspace.',
      detail: 'Disposal failed',
    }
    errorSession.nextReset = async () => ({
      kind: ResetOutcomeKind.Failed,
      state: { phase: Phase.Failed, resetFailed: true, message: 'Partial unlink.' },
    })
    errorSession.nextClose = async () => {
      errorSession.state = closeErrorState
    }

    const nav = createNavHarness()
    const first = mountMenuWithReset({ session: errorSession, onBoot: nav.onBoot })
    pressKey(first.doc, BootKey.Four)
    findAction(first.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    findAction(first.root, ResetAction.CloseSession)!.click()
    await flushMicrotasks()
    findAction(first.root, ResetAction.Back)!.click()
    expect(first.root.dataset[BootDataset.View]).toBe(BootView.Root)

    // Attempting to boot Console from Root must neither persist nor navigate.
    pressKey(first.doc, BootKey.Two)
    await flushMicrotasks()
    expect(nav.getRemembered()).toBe(0)
    expect(nav.getNavigated()).toBe(0)
    expect(allText(first.root)).toContain('Boot failed: Could not close the workspace.')
    // DEFAULT must remain on Desktop since rememberMode never ran.
    const desktopRow = first.root.findFirst((el) => el.dataset[BootDataset.Target] === 'desktop')!
    expect(allText(desktopRow)).toContain('DEFAULT')
    first.handle.dispose()

    // 2. Root boot hitting retained runtime (Remedy.Unavailable) locks root until release.
    const retainedRoot = new FakeBootSession()
    const unavailableState: State = {
      phase: Phase.Failed,
      remedy: Remedy.Unavailable,
      message: 'Close this tab and open Waffle OS in a new tab.',
    }
    retainedRoot.nextClose = async () => {
      retainedRoot.state = unavailableState
    }
    const second = mountMenuWithReset({ session: retainedRoot, onBoot: nav.onBoot })
    pressKey(second.doc, BootKey.Four)
    findAction(second.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    findAction(second.root, ResetAction.Back)!.click()
    pressKey(second.doc, BootKey.One)
    await flushMicrotasks()

    expect(nav.getRemembered()).toBe(0)
    expect(nav.getNavigated()).toBe(0)
    expect(second.root.dataset[BootDataset.Busy]).toBe('true')
    expect(collectButtons(second.root).every((btn) => btn.disabled)).toBe(true)
    expect(allText(second.root)).toContain('Close this tab and open Waffle OS in a new tab.')

    // Releasing the retained owner unlocks root menu cleanly.
    retainedRoot.emit({
      phase: Phase.Failed,
      remedy: Remedy.Retry,
      message: 'The previous session ended.',
    })
    expect(second.root.dataset[BootDataset.Busy]).toBeUndefined()
    expect(collectButtons(second.root).every((btn) => !btn.disabled)).toBe(true)
    expect(allText(second.root)).toContain('The previous session ended.')
    second.handle.dispose()

    // 3. Reset sub-view boot hitting retained runtime transitions to locked Unavailable until release.
    const retainedSubView = new FakeBootSession()
    retainedSubView.nextClose = async () => {
      retainedSubView.state = unavailableState
    }
    const third = mountMenuWithReset({ session: retainedSubView, onBoot: nav.onBoot })
    pressKey(third.doc, BootKey.Four)
    findAction(third.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    findAction(third.root, ResetAction.BootDesktop)!.click()
    await flushMicrotasks()

    expect(findAction(third.root, ResetAction.Back)).toBeNull()
    expect(pressKey(third.doc, BootKey.Escape).defaultPrevented).toBe(false)
    expect(allText(third.root)).toContain('Close this tab and open Waffle OS in a new tab.')

    retainedSubView.emit({
      phase: Phase.Failed,
      remedy: Remedy.Retry,
      message: 'The previous session ended.',
    })
    expect(findAction(third.root, ResetAction.Back)).not.toBeNull()
    expect(findAction(third.root, ResetAction.Retry)).not.toBeNull()
    third.handle.dispose()
  })

  test('verified FailedLoad from loadSession hands off to onStaleLoad; unverified error shows inline failure', async () => {
    const stale = mountMenuWithReset({
      loadSession: async () => {
        throw new FailedLoad(new Error('404 session chunk'), Promise.resolve(true))
      },
    })
    pressKey(stale.doc, BootKey.Four)
    findAction(stale.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    expect(stale.staleDetails).toEqual(['404 session chunk'])
    stale.handle.dispose()

    const unverified = mountMenuWithReset({
      loadSession: async () => {
        throw new FailedLoad(new Error('Offline network error'), Promise.resolve(false))
      },
    })
    pressKey(unverified.doc, BootKey.Four)
    findAction(unverified.root, ResetAction.Confirm)!.click()
    await flushMicrotasks()
    expect(unverified.staleDetails).toEqual([])
    expect(allText(unverified.root)).toContain('Offline network error')
    expect(findAction(unverified.root, ResetAction.Retry)).not.toBeNull()
    expect(findAction(unverified.root, ResetAction.Back)).not.toBeNull()
    unverified.handle.dispose()
  })

  test('an expired session can offer Reload while the reset failure is still visible', async () => {
    const check = slowBootLoad('Missing session')
    const session = new FakeBootSession()
    const { root, doc, staleDetails, handle } = await openAndConfirm(session, {
      loadSession: check.fail,
    })
    expect(allText(root)).toContain('Missing session')
    expect(doc.activeElement).toBe(findAction(root, ResetAction.Back)!)
    expect(check.stop).not.toHaveBeenCalled()
    expect(staleDetails).toEqual([])
    check.answer(true)
    await flushMicrotasks()
    expect(staleDetails).toEqual(['Missing session'])
    expect(session.resetCalls).toBe(0)
    expect(session.eraseCalls).toEqual([])
    handle.dispose()
  })

  test.each(['back', 'retry', 'dispose'])('%s ends the failed session check', async (action) => {
    const check = slowBootLoad('Missing session')
    const session = new FakeBootSession()
    let attempts = 0
    const { root, doc, staleDetails, handle } = await openAndConfirm(session, {
      loadSession: () => (++attempts === 1 ? check.fail() : Promise.resolve(session)),
    })
    expect(check.stop).not.toHaveBeenCalled()
    if (action === 'back') pressKey(doc, BootKey.Escape)
    if (action === 'retry') findAction(root, ResetAction.Retry)!.click()
    if (action === 'dispose') handle.dispose()
    expect(check.stop).toHaveBeenCalledTimes(1)
    check.answer(true)
    await flushMicrotasks()
    expect(staleDetails).toEqual([])
    expect(session.resetCalls).toBe(action === 'retry' ? 1 : 0)
    handle.dispose()
  })
})

async function runNavProbe(config: {
  mode: ShellModeValue
  href: string
  saved: boolean
  order?: string[]
}) {
  const session = new FakeBootSession()
  const assigned: string[] = []
  let reloaded = 0
  session.nextClose = async () => {
    config.order?.push('close')
  }

  const pending = navigatePostResetBoot({
    mode: config.mode,
    session,
    rememberMode: (mode) => {
      config.order?.push(`remember:${mode}`)
      return config.saved
    },
    shellParam: SHELL_QUERY_PARAM,
    href: config.href,
    assign: (url) => {
      config.order?.push(`assign:${url}`)
      assigned.push(url)
    },
    reload: () => {
      reloaded++
    },
    navigate: async (action) => {
      action()
      return new Promise<never>(() => {})
    },
  })
  void pending
  await flushMicrotasks()
  return { session, assigned, reloaded }
}

describe('navigatePostResetBoot', () => {
  test('closes session unconditionally, persists mode, and calls assign when cleaned URL differs', async () => {
    const order: string[] = []
    const { session, assigned, reloaded } = await runNavProbe({
      mode: ShellMode.Console,
      href: 'https://waffleos.dev/?boot=menu&shell=desktop#pane',
      saved: true,
      order,
    })

    expect(session.closeCalls).toBe(1)
    expect(assigned).toEqual(['https://waffleos.dev/#pane'])
    expect(reloaded).toBe(0)
    expect(order).toEqual(['close', 'remember:console', 'assign:https://waffleos.dev/#pane'])
  })

  test('calls reload instead of assign when cleaned URL matches location.href (hashed same-URL guard)', async () => {
    const { session, assigned, reloaded } = await runNavProbe({
      mode: ShellMode.Desktop,
      href: 'https://waffleos.dev/#home',
      saved: true,
    })

    expect(session.closeCalls).toBe(1)
    expect(assigned).toEqual([])
    expect(reloaded).toBe(1)
  })

  test('pins shell query param when storage is blocked and reloads if URL already matches', async () => {
    const { session, assigned, reloaded } = await runNavProbe({
      mode: ShellMode.Console,
      href: 'https://waffleos.dev/?shell=console#home',
      saved: false,
    })

    expect(session.closeCalls).toBe(1)
    expect(assigned).toEqual([])
    expect(reloaded).toBe(1)
  })

  test('rejects with PostResetCloseError without persisting or navigating on close/save failure or retained owner', async () => {
    const nav = createNavHarness()
    const closeFailure = new FakeBootSession()
    closeFailure.nextClose = async () => {
      closeFailure.state = {
        phase: Phase.Closed,
        message: 'Could not close the workspace.',
        saveError: 'Checkpoint flush failed.',
      }
    }

    const closeErr = await nav
      .boot(ShellMode.Console, closeFailure)
      .catch((error: unknown) => error)
    expect(closeErr).toBeInstanceOf(PostResetCloseError)
    expect((closeErr as PostResetCloseError).unavailable).toBe(false)
    expect((closeErr as Error).message).toContain('Could not close the workspace.')
    expect((closeErr as Error).message).toContain('Checkpoint flush failed.')
    expect(nav.getRemembered()).toBe(0)
    expect(nav.getNavigated()).toBe(0)

    const retained = new FakeBootSession()
    retained.nextClose = async () => {
      retained.state = {
        phase: Phase.Failed,
        remedy: Remedy.Unavailable,
        message: 'Close this tab and open Waffle OS in a new tab.',
      }
    }

    const retainedErr = await nav.boot(ShellMode.Desktop, retained).catch((error: unknown) => error)
    expect(retainedErr).toBeInstanceOf(PostResetCloseError)
    expect((retainedErr as PostResetCloseError).unavailable).toBe(true)
    expect((retainedErr as PostResetCloseError).sessionState.remedy).toBe(Remedy.Unavailable)
    expect(nav.getRemembered()).toBe(0)
    expect(nav.getNavigated()).toBe(0)
  })

  test('rejects cleanly when navigation is refused so callers can restore controls', async () => {
    const session = new FakeBootSession()

    await expect(
      navigatePostResetBoot({
        mode: ShellMode.Desktop,
        session,
        rememberMode: () => true,
        shellParam: SHELL_QUERY_PARAM,
        href: 'https://waffleos.dev/?boot=menu',
        assign: () => {},
        reload: () => {},
        navigate: async () => {
          throw new Error('The page did not reload. Reload it yourself.')
        },
      }),
    ).rejects.toThrow('The page did not reload. Reload it yourself.')
    expect(session.closeCalls).toBe(1)
  })
})
