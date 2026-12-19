import { RELOAD, UPDATED } from '../update/panic'
import type { Session } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { HaltReason, Phase, Remedy, Wait, type State } from '../session/state'
import { describe, sentences } from '../session/storage'
import {
  Answer,
  BannerCommand,
  summarizeHeldPaths,
  type BannerAction,
  type ConfirmBar,
} from './confirm-bar'
import type { StatusLine } from './status'

/**
 * Banners shown while no shell is live. `Halted` and `Error` take focus and answer their keys;
 * `Waiting` and `Following` are notices with nothing to act on and take neither.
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
  Clipboard: 'clipboard',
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
  /** Erases a damaged workspace, then boots an empty one. */
  eraseWorkspace(): void
  /** Starts an empty workspace after the browser's data for the site was cleared. */
  startFresh(): void
  /** Retries a failed home reset (`true`) or closes the session (`false`). */
  settleFailedReset(retry: boolean): Promise<void>
  /** Prints an error on the console. */
  report(message: string): void
}

function withMessage({ message }: State, status: string): string {
  return message ? `${message} ${status}` : status
}

function liveStatus({ backend = 'opfs' }: State, shell: ShellReadiness): string {
  if (shell === ShellReadiness.Starting) return Text.StartingShell
  if (shell === ShellReadiness.Ended) return Text.ShellEnded
  return `Ready · /home/user · ${backend.toUpperCase()}`
}

/** `detail` is shown under the title unless the title already says it. */
function detailFor(title: string, detail: string | undefined): string | undefined {
  if (!detail || title.includes(detail)) return undefined
  return detail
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
  #notice = false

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
    this.#retire()
    const message = state?.message ?? Text.Booting
    if (state?.wait === undefined) {
      this.#progress(message)
      return
    }
    if (!this.#announce(message)) return
    this.#bar.showBanner({ id: RecoveryBanner.Waiting, title: message, actions: [] })
  }

  resetting(): void {
    this.#retire()
    this.#progress(Text.Resetting)
  }

  /** The system is up. "Ready" says more: the terminal in view has a `shell` that takes typing. */
  live(state: State, shell: ShellReadiness): void {
    if (this.#failure || (this.#offer && this.#offer.bootId !== state.bootId)) this.#retire()
    this.#progress(withMessage(state, liveStatus(state, shell)))
    if (this.#offer && !this.#notice && !this.#offer.saving) this.#showOffer(this.#offer)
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
  notice(message: string): void {
    if (this.#failure) return
    this.#notice = true
    this.#bar.showBanner({
      id: NOTICE,
      title: message,
      actions: [
        {
          id: RecoveryAction.Dismiss,
          label: 'Dismiss',
          onClick: () => {
            this.#notice = false
            this.#bar.dismissBanner(NOTICE)
            if (this.#offer) this.#showOffer(this.#offer)
          },
        },
      ],
    })
  }

  /** The page keeps a verified offer behind a terminal refusal or a pending confirmation. */
  offer(session: Offer['session'], detail: string): void {
    const { bootId, phase, parked } = session.state
    if (
      this.#failure ||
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
    if (this.#notice || this.#offer !== offer) return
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
    if (offer !== this.#offer || this.#notice || offer.saving) return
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

  #retire(): void {
    this.#offer = undefined
    this.#failure = undefined
    this.#notice = false
    this.#bar.dismissBanner(NOTICE)
    this.#bar.dismissBanner(UPDATE)
    this.#bar.dismissBanner(LiveConfirm.RetryReset)
  }

  updated(detail: string, reload: () => void): void {
    if (!this.#announce(UPDATED)) return
    this.#banner(UPDATE, UPDATED, detail, [
      { id: RecoveryAction.Reload, label: RELOAD, primary: true, onClick: reload },
    ])
  }

  /** The session module could not load (no isolation, no secure context, ...). */
  unavailable(detail: string): void {
    if (!this.#announce(detail)) return
    this.#banner(RecoveryBanner.Error, detail, undefined, [this.#retryAction()])
  }

  /** Renders a state other than Booting, Resetting and Ready. */
  render(state: State): void {
    this.#retire()
    this.#failure = state
    if (state.reloading) {
      this.#progress('Loading the page again.')
      return
    }
    if (state.remedy === Remedy.Reload) {
      this.updated(sentences(state.message, state.detail), () => this.#actions.reload(state))
      return
    }
    if (state.phase === Phase.Closed) {
      this.#closed(state)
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
    this.#banner(
      RecoveryBanner.Error,
      message,
      detailFor(message, state.detail),
      this.#remedies(state),
    )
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

  /** Aborts a pending failed-reset question (the session is stopping). */
  cancel(): void {
    this.#retire()
    for (const id of RECOVERY_IDS) this.#bar.dismissBanner(id)
  }

  /** A status listener can retire this failure or publish a newer one synchronously. */
  #announce(text: string, suffix?: string): boolean {
    const failure = this.#failure
    this.#status.announce(text, suffix)
    return failure === this.#failure && text === this.#status.get().text
  }

  /** The session moved on: the status follows, and a recovery banner no longer applies. */
  #progress(status: string): void {
    if (!this.#announce(status)) return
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

  #closed(state: State): void {
    if (state.haltReason === HaltReason.Reboot && !state.saveError && !state.message) {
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
    this.#banner(RecoveryBanner.Halted, title, undefined, [
      {
        id: RecoveryAction.Boot,
        label,
        primary: true,
        commands: [BannerCommand.Accept],
        onClick: () => this.#actions.reopen(),
      },
    ])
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
