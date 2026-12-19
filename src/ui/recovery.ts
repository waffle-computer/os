import type { Session } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { HaltReason, Phase, Remedy, Wait, type State } from '../session/state'
import { describe } from '../session/storage'
import {
  BannerCommand,
  summarizeHeldPaths,
  type BannerAction,
  type ConfirmBar,
} from './confirm-bar'

const TITLE_BASE = 'Waffle OS'

/**
 * Banners shown while no shell is live. `Halted` and `Error` take focus and answer their keys;
 * `Waiting` and `Following` are notices with nothing to act on and take neither.
 */
export const RecoveryBanner = {
  /** Booting waits on a previous owner of the workspace; it has nothing to act on. */
  Waiting: 'waiting',
  /** Another tab runs Waffle OS; this one starts by itself once that tab closes. */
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

const RecoveryAction = {
  Boot: 'boot',
  Retry: 'retry',
  Erase: 'erase',
  StartFresh: 'start-fresh',
  EraseStorage: 'erase-storage',
  Dismiss: 'dismiss',
} as const

const RECOVERY_IDS = Object.values(RecoveryBanner)

const Text = {
  Booting: 'Booting',
  StartingShell: 'Starting shell…',
  ShellEnded: 'Shell ended',
  Resetting: 'Resetting home',
  Following: 'Waffle OS is running in another tab.',
  FollowingDetail: 'It starts here when that tab closes.',
  BootFailed: 'Boot failed.',
  Panic: 'Kernel panic: init exited',
  CpuStopped: 'System halted (CPU stopped).',
  Halted: 'System halted.',
} as const

const TitleSuffix = {
  Error: 'Error',
  Halted: 'Halted',
} as const

/** The live status region and the document title; the top bar mirrors it in Desktop mode. */
export class StatusLine {
  readonly #el: HTMLElement
  onChange?: (text: string) => void

  constructor(el: HTMLElement) {
    this.#el = el
  }

  announce(summary: string, titleSuffix?: string): void {
    this.#el.textContent = summary
    this.#el.ownerDocument.title = titleSuffix ? `${TITLE_BASE} · ${titleSuffix}` : TITLE_BASE
    this.onChange?.(summary)
  }
}

export interface RecoveryActions {
  /** Boots the workspace again from a clean console. */
  reopen(): void
  /** Erases a damaged workspace, then boots an empty one. */
  eraseWorkspace(): void
  /** Starts an empty workspace after the browser's data for the site was cleared. */
  startFresh(): void
  /** Deletes the files in storage the browser cannot open, then starts an empty workspace. */
  eraseStorage(): void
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
  #resetRetry: AbortController | undefined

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
    this.#bar.dismissBanner(NOTICE)
    const message = state?.message ?? Text.Booting
    if (state?.wait === undefined) {
      this.#progress(message)
      return
    }
    this.#status.announce(message)
    this.#bar.showBanner({ id: RecoveryBanner.Waiting, title: message, actions: [] })
  }

  resetting(): void {
    this.#progress(Text.Resetting)
  }

  /** The system is up. "Ready" says more: the terminal in view has a `shell` that takes typing. */
  live(state: State, shell: ShellReadiness): void {
    this.#progress(withMessage(state, liveStatus(state, shell)))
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
    this.#bar.showBanner({
      id: NOTICE,
      title: message,
      actions: [
        {
          id: RecoveryAction.Dismiss,
          label: 'Dismiss',
          onClick: () => this.#bar.dismissBanner(NOTICE),
        },
      ],
    })
  }

  /** The session module could not load (no isolation, no secure context, ...). */
  unavailable(detail: string): void {
    this.#status.announce(detail)
    this.#banner(RecoveryBanner.Error, detail, undefined, [this.#retryAction(RecoveryAction.Retry)])
  }

  /** Renders a state other than Booting, Resetting and Ready. */
  render(state: State): void {
    if (state.phase === Phase.Closed) {
      this.#closed(state)
      return
    }
    if (state.phase === Phase.Following) {
      this.#following(state)
      return
    }
    const message = state.message ?? Text.BootFailed
    this.#status.announce(message, TitleSuffix.Error)
    if (state.resetFailed) {
      void this.#failedReset(message)
      return
    }
    this.#banner(
      RecoveryBanner.Error,
      message,
      detailFor(message, state.detail),
      this.#remedies(state),
    )
  }

  /**
   * Retry on Enter. A damaged workspace, or storage the browser cannot open, also offers to erase
   * it: a button only, never a key, since erasing cannot be undone. Once the site's data was cleared nothing is left to retry or lose,
   * so Enter starts fresh.
   */
  #remedies(state: State): BannerAction[] {
    if (state.remedy === Remedy.StartFresh) return [this.#startFreshAction()]
    const retry = this.#retryAction(RecoveryAction.Retry)
    const erase = this.#eraseAction(state.remedy)
    return erase ? [{ ...retry, primary: false }, erase] : [retry]
  }

  /** Aborts a pending failed-reset question (the session is stopping). */
  cancel(): void {
    this.#resetRetry?.abort()
    this.#resetRetry = undefined
  }

  /** The session moved on: the status follows, and a recovery banner no longer applies. */
  #progress(status: string): void {
    this.#status.announce(status)
    for (const id of RECOVERY_IDS) this.#bar.dismissBanner(id)
  }

  /**
   * Following another tab is not a failure: nothing to retry or act on, so the banner neither
   * takes focus nor keys. It clears once this tab boots, when the leading tab closes.
   */
  #following(state: State): void {
    const message = state.message ?? Text.Following
    this.#status.announce(message)
    const detail = state.wait === Wait.OtherVersion ? undefined : Text.FollowingDetail
    this.#bar.showBanner({ id: RecoveryBanner.Following, title: message, detail, actions: [] })
  }

  #closed(state: State): void {
    if (state.haltReason === HaltReason.Reboot && !state.saveError && !state.message) {
      this.#actions.reopen()
      return
    }
    // A superseded runtime is on its way back through presence: it follows or boots from disk.
    if (state.haltReason === HaltReason.Superseded && !state.saveError) {
      this.#progress(state.message ?? Text.Booting)
      return
    }
    if (state.saveError || (state.message && state.haltReason !== HaltReason.InitExited)) {
      const error = state.saveError ?? state.message!
      this.#status.announce(error, TitleSuffix.Error)
      this.#banner(RecoveryBanner.Error, error, undefined, [
        this.#retryAction(RecoveryAction.Retry),
      ])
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
    this.#status.announce(title, TitleSuffix.Halted)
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

  #eraseAction(remedy: Remedy | undefined): BannerAction | undefined {
    if (remedy === Remedy.EraseWorkspace) {
      return {
        id: RecoveryAction.Erase,
        label: 'Erase workspace',
        danger: true,
        onClick: () => this.#actions.eraseWorkspace(),
      }
    }
    if (remedy !== Remedy.EraseStorage) return undefined
    return {
      id: RecoveryAction.EraseStorage,
      label: 'Erase and start fresh',
      danger: true,
      onClick: () => this.#actions.eraseStorage(),
    }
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

  #retryAction(id: string): BannerAction {
    return {
      id,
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
  ): void {
    this.#bar.showBanner({ id, title, detail, actions, takeFocus: true })
  }

  async #failedReset(message: string): Promise<void> {
    this.#resetRetry?.abort()
    const abort = new AbortController()
    this.#resetRetry = abort
    try {
      const retry = await this.#bar.request(
        {
          id: LiveConfirm.RetryReset,
          title: 'Home may be partially removed. Retry reset?',
          detail: message,
          confirmLabel: 'Retry reset',
          cancelLabel: 'Close session',
          danger: true,
        },
        abort.signal,
      )
      if (abort.signal.aborted) return
      await this.#actions.settleFailedReset(retry)
    } catch (error) {
      if (!abort.signal.aborted) this.#actions.report(describe(error))
    }
  }
}

/** Host confirmations a live session asks for: reset and clean. */
export function bindLiveConfirmations(session: Session, bar: ConfirmBar): void {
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
