import type { Session } from '../session/session'
import { HaltReason, Phase, Remedy, type State } from '../session/state'
import { describe } from '../session/storage'
import { summarizeHeldPaths, type BannerAction, type ConfirmBar } from './confirm-bar'

const TITLE_BASE = 'Waffle OS'

/** Banners shown while no shell is live. They take focus and handle their own keys. */
export const RecoveryBanner = {
  /** Booting waits on a previous owner of the workspace; it has nothing to act on. */
  Waiting: 'waiting',
  Halted: 'halted',
  Released: 'released',
  Paused: 'paused',
  Error: 'error',
  Busy: 'busy',
} as const

/** Host confirmations requested while a shell is live; they never take focus. */
export const LiveConfirm = {
  Reset: 'reset-home',
  Clean: 'pkg-clean',
  RetryReset: 'retry-reset',
  Release: 'release-workspace',
  PowerOff: 'power-off',
  Reboot: 'reboot',
  Clipboard: 'clipboard',
} as const

const RecoveryKey = { Enter: 'Enter', TakeOver: 't', Retry: 'r' } as const

const RecoveryAction = {
  Boot: 'boot',
  Reopen: 'reopen',
  Retry: 'retry',
  TakeOver: 'takeover',
  Dismiss: 'dismiss',
  Release: 'release',
  Erase: 'erase',
} as const

const RECOVERY_IDS: ReadonlySet<string> = new Set(Object.values(RecoveryBanner))

const Text = {
  Booting: 'Booting',
  Resetting: 'Resetting home',
  TakingOver: 'Taking over workspace',
  Busy: '/home/user is held by another tab',
  BootFailed: 'Boot failed.',
  OwnershipLost: 'Workspace ownership was lost. Session paused.',
  Released: 'Workspace released.',
  Panic: 'Kernel panic: init exited',
  CpuStopped: 'System halted (CPU stopped).',
  Halted: 'System halted.',
} as const

const TitleSuffix = {
  Busy: 'Busy',
  Error: 'Error',
  Halted: 'Halted',
  Paused: 'Paused',
  Released: 'Released',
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
  /** Takes the workspace over from another tab. */
  takeOver(): void
  /** Erases a damaged workspace, then boots an empty one. */
  eraseWorkspace(): void
  /** Retries a failed home reset (`true`) or closes the session (`false`). */
  settleFailedReset(retry: boolean): Promise<void>
  /** Prints an error on the console. */
  report(message: string): void
}

function readyStatus(state: State): string {
  const backend = (state.backend ?? 'opfs').toUpperCase()
  const ready = `Ready · /home/user · ${backend}`
  return state.message ? `${state.message} ${ready}` : ready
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

  takingOver(): void {
    this.#progress(Text.TakingOver)
  }

  ready(state: State): void {
    this.#progress(readyStatus(state))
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
    if (state.phase === Phase.Busy) {
      this.#busy(state)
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
   * Retry always, on Enter. A damaged workspace also offers to erase it: a button only, never a
   * key, since erasing cannot be undone.
   */
  #remedies(state: State): BannerAction[] {
    const retry = this.#retryAction(RecoveryAction.Retry)
    if (state.remedy !== Remedy.EraseWorkspace) return [retry]
    const erase: BannerAction = {
      id: RecoveryAction.Erase,
      label: 'Erase workspace',
      danger: true,
      onClick: () => this.#actions.eraseWorkspace(),
    }
    return [{ ...retry, primary: false }, erase]
  }

  /** Aborts a pending failed-reset question (the session is stopping). */
  cancel(): void {
    this.#resetRetry?.abort()
    this.#resetRetry = undefined
  }

  /** The session moved on: the status follows, and a recovery banner no longer applies. */
  #progress(status: string): void {
    this.#status.announce(status)
    const shown = this.#bar.activeId
    if (shown !== undefined && RECOVERY_IDS.has(shown)) this.#bar.dismissBanner(shown)
  }

  #busy(state: State): void {
    const message = state.message ?? Text.Busy
    this.#status.announce(message, TitleSuffix.Busy)
    this.#banner(RecoveryBanner.Busy, message, undefined, [
      {
        id: RecoveryAction.Retry,
        label: 'Retry',
        keys: [RecoveryKey.Retry],
        onClick: () => this.#actions.reopen(),
      },
      {
        id: RecoveryAction.TakeOver,
        label: 'Take over',
        primary: true,
        keys: [RecoveryKey.TakeOver],
        onClick: () => this.#actions.takeOver(),
      },
    ])
  }

  #closed(state: State): void {
    if (state.haltReason === HaltReason.Reboot && !state.saveError && !state.message) {
      this.#actions.reopen()
      return
    }
    if (state.ownershipLost || state.haltReason === HaltReason.OwnershipLost) {
      this.#halt(RecoveryBanner.Paused, Text.OwnershipLost, TitleSuffix.Paused, 'Reopen')
      return
    }
    if (state.haltReason === HaltReason.Released) {
      this.#halt(RecoveryBanner.Released, Text.Released, TitleSuffix.Released, 'Reopen')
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
      this.#halt(RecoveryBanner.Halted, panic, TitleSuffix.Halted, 'Reboot')
      return
    }
    const halted = state.haltReason === HaltReason.Halt ? Text.CpuStopped : Text.Halted
    this.#halt(RecoveryBanner.Halted, halted, TitleSuffix.Halted, 'Boot')
  }

  #halt(id: string, title: string, suffix: string, label: string): void {
    this.#status.announce(title, suffix)
    const action = id === RecoveryBanner.Halted ? RecoveryAction.Boot : RecoveryAction.Reopen
    this.#banner(id, title, undefined, [
      {
        id: action,
        label,
        primary: true,
        keys: [RecoveryKey.Enter],
        onClick: () => this.#actions.reopen(),
      },
    ])
  }

  #retryAction(id: string): BannerAction {
    return {
      id,
      label: 'Retry',
      primary: true,
      keys: [RecoveryKey.Enter, RecoveryKey.Retry],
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

/** Host confirmations a live session asks for: reset, clean, and the release request. */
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
  session.onReleaseRequested = () => {
    bar.showBanner({
      id: LiveConfirm.Release,
      title: 'Another tab requested /home/user.',
      detail: 'Releasing will power off this session and save OPFS.',
      actions: [
        {
          id: RecoveryAction.Dismiss,
          label: 'Dismiss',
          onClick: () => bar.dismissBanner(LiveConfirm.Release),
        },
        {
          id: RecoveryAction.Release,
          label: 'Release workspace',
          primary: true,
          danger: true,
          onClick: () => {
            bar.dismissBanner(LiveConfirm.Release)
            void session.releaseWorkspace()
          },
        },
      ],
    })
  }
}
