import { ShellMode, type ShellModeValue } from '../shell-mode'
import { CHECKING_UPDATE, RELOAD, UPDATED } from '../update/panic'
import type { Session } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { describe, HaltReason, Phase, Remedy, sentences, Wait, type State } from '../session/state'
import {
  Answer,
  BannerCommand,
  summarizeHeldPaths,
  type BannerAction,
  type ConfirmBar,
} from './confirm-bar'
import type { Status, StatusLine } from './status'

/** A detached presentation cannot display its own retry. Keep the same host and running boot. */
export function offerPresentationRetry(
  panic: HTMLElement,
  error: unknown,
  attach: () => void,
  signal: AbortSignal,
  mode: ShellModeValue = ShellMode.Desktop,
): void {
  if (signal.aborted) return
  const retry = panic.ownerDocument.createElement('button')
  retry.type = 'button'
  retry.className = 'wos-btn is-primary'
  retry.textContent = `Retry ${mode}`
  function clear(): void {
    signal.removeEventListener('abort', clear)
    retry.removeEventListener('click', restore)
    if (!panic.contains(retry)) return
    panic.hidden = true
    panic.replaceChildren()
    panic.removeAttribute('role')
  }
  function restore(): void {
    if (signal.aborted || !panic.contains(retry)) return
    clear()
    try {
      attach()
    } catch (cause) {
      offerPresentationRetry(panic, cause, attach, signal, mode)
    }
  }
  panic.textContent = `Could not display the ${mode}\n${describe(error)}\n\n`
  panic.append(retry)
  panic.setAttribute('role', 'alert')
  panic.hidden = false
  signal.addEventListener('abort', clear, { once: true })
  retry.addEventListener('click', restore)
  retry.focus()
}

/**
 * Banners shown while no shell is live. Only a halt or error with actions takes focus and keys.
 */
export const RecoveryBanner = {
  /** Booting waits on a previous owner of the workspace; it has nothing to act on. */
  Waiting: 'waiting',
  /** This tab waits for its turn to run the workspace. */
  Following: 'following',
  Halted: 'halted',
  Error: 'error',
} as const

/** Host confirmations requested while a shell is live; they never take focus. */
export const LiveConfirm = {
  Reset: 'reset-home',
  Clean: 'pkg-clean',
  RetryReset: 'retry-reset',
  PowerOff: 'power-off',
  Reboot: 'reboot',
} as const

/** Something to tell the user over a live shell, such as why the boot is a fresh one. */
export const NOTICE = 'notice'

const UPDATE = 'update'

interface Offer {
  readonly session: Pick<Session, 'state' | 'saveAndReload'>
  readonly bootId: number
  readonly detail: string
  saving: boolean
}

function available({ session: { state }, bootId }: Offer): boolean {
  return state.phase === Phase.Ready && state.bootId === bootId && !state.parked && !state.closing
}

const RecoveryAction = {
  Reload: 'reload',
  Save: 'save-reload',
  Later: 'later',
  Boot: 'boot',
  BootMenu: 'boot-menu',
  Retry: 'retry',
  Erase: 'erase',
  StartFresh: 'start-fresh',
  Dismiss: 'dismiss',
} as const

const RECOVERY_IDS = Object.values(RecoveryBanner)

const Text = {
  Booting: 'Booting',
  StartingShell: 'Starting shell…',
  ShellEnded: 'Shell ended',
  Resetting: 'Resetting home',
  Following: 'Waffle OS is running in another tab.',
  Connecting: 'Following another tab · Connecting…',
  Mirrored: 'Following another tab · Terminal ready',
  FollowingDetail: 'It starts here when the workspace is available.',
  BootFailed: 'Boot failed.',
  Panic: 'Kernel panic: init exited',
  CpuStopped: 'System halted (CPU stopped).',
  Halted: 'System halted.',
} as const

const TitleSuffix = {
  Error: 'Error',
  Halted: 'Halted',
} as const

export interface RecoveryActions {
  isCurrent(state: State | undefined): boolean
  reload(state: State): void
  /** Boots the workspace again from a clean console. */
  reopen(): void
  /** Optional entry into the bundled page's pre-boot firmware menu. */
  readonly openBootMenu?: () => void
  /** Erases a damaged workspace, then boots a fresh one. */
  eraseWorkspace(): void
  /** Starts a fresh workspace after the browser's data for the site was cleared. */
  startFresh(): void
  /** Retries a failed home reset (`true`) or closes the session (`false`). */
  settleFailedReset(retry: boolean): Promise<void>
  /** Reports an error to the page. */
  report(message: string): void
}

function withMessage({ message }: State, status: string): string {
  return message ? `${message} ${status}` : status
}

function liveStatus({ backend = 'opfs' }: State, shell: ShellReadiness): string {
  if (shell === ShellReadiness.Ready) return `Ready · /home/user · ${backend.toUpperCase()}`
  if (shell === ShellReadiness.Ended) return Text.ShellEnded
  return Text.StartingShell
}

/** Keep a separate final save failure visible, including after the owner releases the page. */
function detailFor(title: string, { detail, saveError }: State): string | undefined {
  const reason = detail && !title.includes(detail) ? detail : undefined
  if (!saveError || title.includes(saveError) || reason?.includes(saveError)) return reason
  if (!reason || saveError.includes(reason)) return saveError
  return sentences(reason, saveError)
}

/**
 * Renders session states the shell cannot run in: the status line, and one recovery banner in
 * the confirm bar. Nothing is written into a terminal, so guest output can never sit beside a
 * host prompt and imitate it.
 */
export class Recovery {
  readonly #bar: ConfirmBar
  readonly #status: StatusLine
  readonly #actions: RecoveryActions
  #failure?: State
  #offer?: Offer
  /** The notice is about shells that cannot start. */
  #untilShell = false
  #retained = false

  constructor(bar: ConfirmBar, status: StatusLine, actions: RecoveryActions) {
    this.#bar = bar
    this.#status = status
    this.#actions = actions
  }

  /**
   * Booting shows progress: the session's message when it has one. While startup waits on a
   * previous owner of the workspace, that wait is shown in the bar too, so it is visible in
   * every shell mode. A boot the session started by itself leaves no older banner behind.
   */
  booting(state?: Pick<State, 'message' | 'wait'>): void {
    if (!this.#retire(state?.wait === Wait.Retirement)) return
    const message = state?.message ?? Text.Booting
    if (state?.wait === undefined) {
      this.#progress(message, true)
      return
    }
    this.#wait(message)
  }

  /** Before a terminal exists only the bar can show this. The answer or the panic replaces it. */
  checkingUpdate(): void {
    this.#wait(CHECKING_UPDATE)
  }

  #wait(message: string): void {
    if (!this.#announce(message)) return
    this.#bar.showBanner({ id: RecoveryBanner.Waiting, title: message, actions: [] })
  }

  resetting(): void {
    if (this.#retire()) this.#progress(Text.Resetting)
  }

  /** The guest is running elsewhere. Input starts once the display takes its replay. */
  following(shell: ShellReadiness): void {
    if ((this.#failure || this.#offer || this.#retained) && !this.#retire()) return
    this.#progress(shell === ShellReadiness.Ready ? Text.Mirrored : Text.Connecting)
  }

  /** A silent startup program can read typing before the shell reports its first prompt. */
  live(state: State, shell: ShellReadiness): void {
    const staleOffer = this.#offer && this.#offer.bootId !== state.bootId
    if ((this.#failure || this.#retained || staleOffer) && !this.#retire()) return
    this.#progress(withMessage(state, liveStatus(state, shell)))
    if (this.#offer && !this.#offer.saving) this.#showOffer(this.#offer)
  }

  /**
   * A new boot reached Ready. Its message says why the user has a fresh shell (another tab ran the
   * workspace, say), and the status line is hidden behind the window title by then. Call it once
   * per boot: Ready is published again for the same one, which must not bring the notice back.
   */
  opened(state: State): void {
    if (state.message) this.notice(state.message)
  }

  /** Shows `message` until it is dismissed, another one takes its place or the next boot starts. */
  notice(message: string, { untilShell = false } = {}): void {
    if (this.#failure || this.#retained) return
    const previous = this.#status.get()
    this.#untilShell = untilShell
    this.#bar.showNotice({
      id: NOTICE,
      title: message,
      actions: [
        {
          id: RecoveryAction.Dismiss,
          label: 'Dismiss',
          onClick: () => this.#endNotice(),
        },
      ],
    })
    this.#endProgress(previous, previous.text)
  }

  shellStarted(): void {
    if (this.#untilShell) this.#endNotice()
  }

  #endNotice(): void {
    this.#untilShell = false
    this.#bar.dismissBanner(NOTICE)
  }

  /** The page keeps a verified offer behind a terminal refusal or a pending confirmation. */
  offer(session: Offer['session'], detail: string): void {
    const { bootId, phase, parked } = session.state
    if (
      this.#failure ||
      this.#retained ||
      phase !== Phase.Ready ||
      bootId === undefined ||
      parked ||
      this.#offer?.saving
    )
      return
    this.#offer = { session, bootId, detail, saving: false }
    this.#showOffer(this.#offer)
  }

  #showOffer(offer: Offer): void {
    if (this.#offer !== offer) return
    const { state } = offer.session
    if (!available(offer)) {
      this.#bar.dismissBanner(UPDATE)
      return
    }
    const actions = [
      { id: RecoveryAction.Later, label: 'Later', onClick: () => this.#accept(offer, false) },
      {
        id: RecoveryAction.Save,
        label: 'Save and reload',
        primary: true,
        onClick: () => this.#accept(offer, true),
      },
    ]
    this.#bar.showBanner({
      id: UPDATE,
      current: () => this.#offer === offer && available(offer),
      title: offer.saving ? 'Saving…' : UPDATED,
      detail: sentences(
        state.saveError ?? offer.detail,
        'Save edits in open programs first. Reloading closes all programs.',
      ),
      actions: offer.saving ? [] : actions,
    })
  }

  #accept(offer: Offer, save: boolean): void {
    if (offer !== this.#offer || offer.saving) return
    const { session, bootId } = offer
    if (!available(offer)) return
    if (!save) {
      this.#offer = undefined
      this.#bar.dismissBanner(UPDATE)
      return
    }
    offer.saving = true
    const saving = session.saveAndReload(bootId)
    this.#showOffer(offer)
    void saving.then(() => {
      offer.saving = false
      this.#showOffer(offer)
    })
  }

  /** A prompt layer can synchronously publish a replacement while closing. */
  #retire(retained = false, failure?: State): boolean {
    this.#retained = retained
    this.#offer = undefined
    this.#failure = failure
    this.#untilShell = false
    // Discard the old banner before declining a question so it cannot reclaim focus.
    if (retained) this.#bar.cancelAll()
    else {
      this.#bar.dismissBanner(NOTICE)
      this.#bar.dismissBanner(UPDATE)
      this.#bar.dismissBanner(LiveConfirm.RetryReset)
    }
    return this.#failure === failure && this.#retained === retained
  }

  updated(detail: string, reload: () => void): void {
    if (this.#retained || !this.#announce(UPDATED)) return
    this.#banner(UPDATE, UPDATED, detail, [
      { id: RecoveryAction.Reload, label: RELOAD, primary: true, onClick: reload },
    ])
  }

  /** The session module could not load (no isolation, no secure context, ...). */
  unavailable(detail: string): void {
    if (this.#retained || !this.#announce(detail)) return
    this.#banner(RecoveryBanner.Error, detail, undefined, [this.#retryAction()])
  }

  /** Renders a state other than Booting, Resetting and Ready. */
  render(state: State, { replay = false } = {}): void {
    if (!this.#retire(state.remedy === Remedy.Unavailable, state)) return
    if (this.#retained) {
      const title = state.message ?? Text.BootFailed
      if (!this.#announce(title, TitleSuffix.Error)) return
      this.#bar.showBanner({
        id: RecoveryBanner.Error,
        title,
        detail: detailFor(title, state),
        actions: [],
      })
      return
    }
    if (state.reloading) {
      this.#progress('Loading the page again.')
      return
    }
    if (state.remedy === Remedy.Reload) {
      this.updated(sentences(state.message, state.detail), () => this.#actions.reload(state))
      return
    }
    if (state.phase === Phase.Closed) {
      this.#closed(state, replay)
      return
    }
    if (state.phase === Phase.Following) {
      this.#following(state)
      return
    }
    const message = state.message ?? Text.BootFailed
    if (!this.#announce(message, TitleSuffix.Error)) return
    if (state.resetFailed) {
      this.#failedReset(message)
      return
    }
    this.#banner(RecoveryBanner.Error, message, detailFor(message, state), this.#remedies(state))
  }

  /** Only a damaged workspace offers erase. Its button never takes a banner shortcut. */
  #remedies(state: State): BannerAction[] {
    if (state.remedy === Remedy.StartFresh) return [this.#startFreshAction()]
    const retry = this.#retryAction()
    if (state.remedy !== Remedy.EraseWorkspace) return [retry]
    return [
      { ...retry, primary: false },
      {
        id: RecoveryAction.Erase,
        label: 'Erase workspace',
        danger: true,
        onClick: () => this.#actions.eraseWorkspace(),
      },
    ]
  }

  /** A new attachment during shutdown must not replay the cancelled boot. */
  cancel(): void {
    const previous = this.#status.get()
    if (!this.#retire()) return
    for (const id of RECOVERY_IDS) this.#bar.dismissBanner(id)
    this.#endProgress(previous, '')
  }

  /** A prompt callback may already have published the next status. */
  #endProgress(previous: Status, text: string): void {
    if (previous.booting && previous === this.#status.get()) this.#status.announce(text)
  }

  /** A status listener can retire this failure or publish a newer one synchronously. */
  #announce(text: string, suffix?: string, booting = false): boolean {
    const failure = this.#failure
    this.#status.announce(text, suffix, booting)
    const current = this.#status.get()
    return failure === this.#failure && text === current.text && booting === current.booting
  }

  /** The session moved on: the status follows, and a recovery banner no longer applies. */
  #progress(status: string, booting = false): void {
    if (!this.#announce(status, undefined, booting)) return
    for (const id of RECOVERY_IDS) this.#bar.dismissBanner(id)
  }

  /**
   * Following another tab is not a failure: nothing to retry or act on, so the banner neither
   * takes focus nor keys. It clears once this tab boots.
   */
  #following(state: State): void {
    const message = state.message ?? Text.Following
    if (!this.#announce(message)) return
    const detail = state.wait === Wait.OtherVersion ? undefined : Text.FollowingDetail
    this.#bar.showBanner({ id: RecoveryBanner.Following, title: message, detail, actions: [] })
  }

  #closed(state: State, replay: boolean): void {
    if (!replay && state.haltReason === HaltReason.Reboot && !state.saveError && !state.message) {
      if (this.#actions.isCurrent(state)) this.#actions.reopen()
      return
    }
    // A superseded runtime is on its way back through presence: it follows or boots from disk.
    if (state.haltReason === HaltReason.Superseded && !state.saveError) {
      this.#progress(state.message ?? Text.Booting)
      return
    }
    if (state.saveError || (state.message && state.haltReason !== HaltReason.InitExited)) {
      const error = state.saveError ?? state.message!
      if (!this.#announce(error, TitleSuffix.Error)) return
      this.#banner(RecoveryBanner.Error, error, undefined, [this.#retryAction()])
      return
    }
    if (state.haltReason === HaltReason.InitExited) {
      const panic = state.message ?? Text.Panic
      this.#halt(panic, 'Reboot')
      return
    }
    const halted = state.haltReason === HaltReason.Halt ? Text.CpuStopped : Text.Halted
    this.#halt(halted, 'Boot')
  }

  #halt(title: string, label: string): void {
    if (!this.#announce(title, TitleSuffix.Halted)) return
    const actions: BannerAction[] = [
      {
        id: RecoveryAction.Boot,
        label,
        primary: true,
        commands: [BannerCommand.Accept],
        onClick: () => this.#actions.reopen(),
      },
    ]
    const openBootMenu = this.#actions.openBootMenu
    if (openBootMenu) {
      actions.push({
        id: RecoveryAction.BootMenu,
        label: 'Boot menu',
        onClick: () => openBootMenu(),
      })
    }
    this.#banner(RecoveryBanner.Halted, title, undefined, actions)
  }

  #startFreshAction(): BannerAction {
    return {
      id: RecoveryAction.StartFresh,
      label: 'Start fresh',
      primary: true,
      commands: [BannerCommand.Accept],
      onClick: () => this.#actions.startFresh(),
    }
  }

  #retryAction(): BannerAction {
    return {
      id: RecoveryAction.Retry,
      label: 'Retry',
      primary: true,
      commands: [BannerCommand.Accept, BannerCommand.Retry],
      onClick: () => this.#actions.reopen(),
    }
  }

  #banner(
    id: string,
    title: string,
    detail: string | undefined,
    actions: readonly BannerAction[],
    persistentQuestion = false,
  ): void {
    const failure = this.#failure
    this.#bar.showBanner({
      id,
      title,
      detail,
      actions,
      takeFocus: true,
      once: true,
      current: () => failure === this.#failure && this.#actions.isCurrent(failure),
      persistentQuestion,
    })
  }

  #failedReset(message: string): void {
    const settle = (retry: boolean) => {
      void this.#actions
        .settleFailedReset(retry)
        .catch((error: unknown) => this.#actions.report(describe(error)))
    }
    this.#banner(
      LiveConfirm.RetryReset,
      'Home may be partially removed. Retry reset?',
      message,
      [
        { id: Answer.Cancel, label: 'Close session', onClick: () => settle(false) },
        {
          id: Answer.Confirm,
          label: 'Retry reset',
          danger: true,
          primary: true,
          onClick: () => settle(true),
        },
      ],
      true,
    )
  }
}

/** Host confirmations a live session asks for: reset and clean. */
export function bindLiveConfirmations(
  session: Pick<Session, 'confirmations'>,
  bar: ConfirmBar,
): void {
  session.confirmations = {
    confirmReset: (signal) =>
      bar.request(
        {
          id: LiveConfirm.Reset,
          title: 'Delete everything in /home/user and reboot?',
          detail: 'All files in /home/user will be permanently erased.',
          confirmLabel: 'Reset home',
          danger: true,
        },
        signal,
      ),
    confirmClean: (paths, signal) =>
      bar.request(
        {
          id: LiveConfirm.Clean,
          title: 'Discard saved system edits?',
          detail: summarizeHeldPaths(paths),
          confirmLabel: 'Discard originals',
          danger: true,
        },
        signal,
      ),
  }
}
