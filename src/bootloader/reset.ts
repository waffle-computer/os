import type { ObserveLoad } from '../session/load'
import {
  describe,
  Phase,
  Remedy,
  ResetOutcomeKind,
  sentences,
  Wait,
  type ResetOutcome,
  type State,
} from '../session/state'
import { requiredLoad } from '../update/load'
import { ShellMode, type ShellModeValue } from '../wm/contract'
import { bootFailure, cleanBootUrl, type BootSession } from './contract'
import { AlertTone, type AlertToneValue } from './wos'

const FOLLOWING_LEAD_DEFAULT = 'Waffle OS is running in another tab.'
const FOLLOWING_GUIDANCE = "Close other tabs or run 'reset' inside the running shell."
const DEFAULT_LOADING_TEXT = 'Loading workspace...'
const DEFAULT_RESETTING_TEXT = 'Resetting /home/user...'
const DEFAULT_ERASING_TEXT = 'Erasing damaged workspace...'
const DEFAULT_CLOSING_TEXT = 'Closing session...'
const DEFAULT_RELOADING_TEXT = 'Loading the page again...'
const DEFAULT_RESET_FAILED_MESSAGE = 'Home may be partially removed. Confirm reset to retry.'
const DEFAULT_CORRUPT_MESSAGE = 'The workspace is damaged and cannot be opened.'
const DEFAULT_UNAVAILABLE_MESSAGE = 'Close this tab and open Waffle OS in a new tab.'
const DEFAULT_START_FRESH_MESSAGE = 'Site data was cleared. Start fresh in a new page.'
const DEFAULT_RELOAD_MESSAGE = 'Waffle OS was updated. Reload the page to continue.'
const DEFAULT_FAILED_MESSAGE = 'Could not reset /home/user.'
const DEFAULT_CLOSE_FAILED_MESSAGE = 'Could not close the workspace.'
const SESSION_CLOSED_MESSAGE = 'Session closed. /home/user was not reset.'

const WAIT_FALLBACK_TEXT: Readonly<Record<Wait, string>> = {
  [Wait.Retirement]: 'Waiting for the previous session to close...',
  [Wait.StorageHandoff]: 'Waiting for storage handles to close...',
  [Wait.PreviousOwner]: 'Waiting for the previous owner to release storage...',
  [Wait.SuspendedLeader]: 'Waiting for a suspended tab to release storage...',
  [Wait.Leader]: 'Waffle OS is starting in another tab.',
  [Wait.OtherVersion]: 'Another tab runs a different version of Waffle OS.',
}

export const ResetStage = {
  Confirm: 'confirm',
  Running: 'running',
  ResetDone: 'reset-done',
  ErasedDone: 'erased-done',
  Following: 'following',
  EraseConfirm: 'erase-confirm',
  ResetFailed: 'reset-failed',
  Unavailable: 'unavailable',
  StartFresh: 'start-fresh',
  Reload: 'reload',
  Failed: 'failed',
  Booting: 'booting',
} as const
export type ResetStageValue = (typeof ResetStage)[keyof typeof ResetStage]

export type ResetDoneStage = typeof ResetStage.ResetDone | typeof ResetStage.ErasedDone

export type ResetViewState =
  | { readonly stage: typeof ResetStage.Confirm }
  | { readonly stage: typeof ResetStage.Running; readonly message: string }
  | { readonly stage: typeof ResetStage.ResetDone; readonly bootError?: string }
  | { readonly stage: typeof ResetStage.ErasedDone; readonly bootError?: string }
  | { readonly stage: typeof ResetStage.Following; readonly message: string }
  | {
      readonly stage: typeof ResetStage.EraseConfirm
      readonly message: string
      readonly detail?: string
    }
  | {
      readonly stage: typeof ResetStage.ResetFailed
      readonly message: string
      readonly detail?: string
    }
  | {
      readonly stage: typeof ResetStage.Unavailable
      readonly message: string
      readonly detail?: string
    }
  | {
      readonly stage: typeof ResetStage.StartFresh
      readonly message: string
      readonly detail?: string
    }
  | {
      readonly stage: typeof ResetStage.Reload
      readonly message: string
      readonly detail?: string
      readonly sessionState: State
    }
  | {
      readonly stage: typeof ResetStage.Failed
      readonly message: string
      readonly detail?: string
      readonly tone?: AlertToneValue
    }
  | {
      readonly stage: typeof ResetStage.Booting
      readonly targetLabel: string
      readonly previous: ResetDoneStage
    }

export interface CleanBootNavigationOptions {
  readonly mode: ShellModeValue
  readonly session: Pick<BootSession, 'state' | 'close'> | null
  readonly rememberMode: (mode: ShellModeValue) => boolean
  readonly shellParam: string
  readonly href: string
  readonly assign: (url: string) => void
  readonly reload: () => void
  readonly navigate: (action: () => void) => Promise<never>
}

/** Raised when `session.close()` leaves a close/save error or retained runtime before navigation. */
export class PostResetCloseError extends Error {
  readonly sessionState: State
  readonly unavailable: boolean

  constructor(sessionState: State) {
    const message = nonEmpty(sessionState.message) ?? DEFAULT_CLOSE_FAILED_MESSAGE
    const detail = formatResetDetail(sessionState)
    super(detail ? sentences(message, detail) : message)
    this.name = 'PostResetCloseError'
    this.sessionState = sessionState
    this.unavailable = sessionState.remedy === Remedy.Unavailable
  }
}

export interface ResetControllerOptions {
  readonly signal: AbortSignal
  readonly loadSession?: (signal?: AbortSignal) => Promise<BootSession>
  readonly observeLoad?: ObserveLoad
  readonly onSessionTouched: (session: BootSession | null) => void
  readonly onStaleLoad?: (detail: string) => void
  readonly onBoot: (mode: ShellModeValue) => Promise<void>
  readonly onStateChange: (state: ResetViewState) => void
}

export interface ResetController {
  readonly getState: () => ResetViewState
  readonly canLeave: () => boolean
  readonly confirmReset: () => Promise<void>
  readonly confirmErase: () => Promise<void>
  readonly retryReset: () => Promise<void>
  readonly closeSession: () => Promise<void>
  readonly startFresh: () => Promise<void>
  readonly reloadUpdate: () => Promise<void>
  readonly bootTarget: (mode: ShellModeValue) => Promise<void>
  readonly dispose: () => void
}

/** Whether Esc and [Back to menu] are permitted for the current Reset sub-view state. */
export function canLeaveReset(state: ResetViewState, inFlight: boolean): boolean {
  if (inFlight) return false
  if (state.stage === ResetStage.Running || state.stage === ResetStage.Booting) return false
  if (state.stage === ResetStage.ResetFailed || state.stage === ResetStage.Unavailable) return false
  return true
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

/** Format diagnostic detail and saveError fields without duplicating identical text. */
export function formatResetDetail(state: State): string | undefined {
  const detail = nonEmpty(state.detail)
  const saveError = nonEmpty(state.saveError)
  if (detail && saveError) {
    if (detail.includes(saveError)) return detail
    return sentences(detail, saveError)
  }
  return detail ?? saveError
}

/** Build the user-facing warning message when another tab already leads the workspace. */
export function formatFollowingMessage(state: State): string {
  const lead = nonEmpty(state.message) ?? FOLLOWING_LEAD_DEFAULT
  if (lead.includes(FOLLOWING_GUIDANCE)) return lead
  return sentences(lead, FOLLOWING_GUIDANCE)
}

/** Extract a live progress line for an active session transition or Wait.* state. */
export function progressMessageForState(state: State): string | undefined {
  if (state.wait) {
    return nonEmpty(state.message) ?? WAIT_FALLBACK_TEXT[state.wait]
  }
  return nonEmpty(state.message)
}

/** Map a failed or non-clean Session state onto a deterministic Reset view stage (no VfsErrorCode). */
export function classifyFailedState(state: State): ResetViewState {
  const detail = formatResetDetail(state)
  const message = nonEmpty(state.message)
  if (state.resetFailed) {
    return {
      stage: ResetStage.ResetFailed,
      message: message ?? DEFAULT_RESET_FAILED_MESSAGE,
      detail,
    }
  }
  if (state.remedy === Remedy.EraseWorkspace) {
    return {
      stage: ResetStage.EraseConfirm,
      message: message ?? DEFAULT_CORRUPT_MESSAGE,
      detail,
    }
  }
  if (state.remedy === Remedy.Unavailable) {
    return {
      stage: ResetStage.Unavailable,
      message: message ?? DEFAULT_UNAVAILABLE_MESSAGE,
      detail,
    }
  }
  if (state.remedy === Remedy.StartFresh) {
    return {
      stage: ResetStage.StartFresh,
      message: message ?? DEFAULT_START_FRESH_MESSAGE,
      detail,
    }
  }
  if (state.remedy === Remedy.Reload) {
    return {
      stage: ResetStage.Reload,
      message: message ?? DEFAULT_RELOAD_MESSAGE,
      detail,
      sessionState: state,
    }
  }
  return {
    stage: ResetStage.Failed,
    message: message ?? DEFAULT_FAILED_MESSAGE,
    detail,
  }
}

function reconcileFailureState(fallbackState: State, currentState?: State): ResetViewState {
  if (!currentState || currentState === fallbackState) {
    return classifyFailedState(fallbackState)
  }
  if (isCleanClosed(currentState)) {
    return { stage: ResetStage.Failed, message: SESSION_CLOSED_MESSAGE, tone: AlertTone.Warn }
  }
  return classifyFailedState(currentState)
}

/** Map a ResetOutcome returned by `Session.resetOfflineHome()` onto a Reset view stage. */
export function classifyResetOutcome(
  outcome: ResetOutcome,
  currentState?: State,
  initialState?: State,
): ResetViewState {
  if (outcome.kind === ResetOutcomeKind.Reset) {
    return { stage: ResetStage.ResetDone }
  }
  if (outcome.kind === ResetOutcomeKind.Following) {
    return { stage: ResetStage.Following, message: formatFollowingMessage(outcome.state) }
  }
  const latest = currentState && currentState !== initialState ? currentState : outcome.state
  return reconcileFailureState(outcome.state, latest)
}

function isCleanClosed(state: State): boolean {
  return state.phase === Phase.Closed && !state.closing && !state.message && !state.saveError
}

function nextViewForSessionChange(
  current: ResetViewState,
  sessionState: State,
  inFlight: boolean,
): ResetViewState | null {
  if (inFlight) {
    if (current.stage !== ResetStage.Running) return null
    const text = progressMessageForState(sessionState)
    return text && text !== current.message ? { stage: ResetStage.Running, message: text } : null
  }
  if (current.stage === ResetStage.Failed) {
    // The Session may prove a runtime file expired after resetOfflineHome already returned.
    if (sessionState.phase !== Phase.Failed || sessionState.closing) return null
    return sessionState.remedy === Remedy.Reload ? classifyFailedState(sessionState) : null
  }
  if (current.stage === ResetStage.Unavailable) {
    return isCleanClosed(sessionState)
      ? { stage: ResetStage.Failed, message: SESSION_CLOSED_MESSAGE, tone: AlertTone.Warn }
      : classifyFailedState(sessionState)
  }
  if (current.stage !== ResetStage.ResetFailed) return null
  if (sessionState.resetFailed || sessionState.closing) return null
  return isCleanClosed(sessionState)
    ? { stage: ResetStage.Failed, message: SESSION_CLOSED_MESSAGE, tone: AlertTone.Warn }
    : classifyFailedState(sessionState)
}

/**
 * Close any touched Session unconditionally, verify a clean closed state before persisting mode,
 * clean the URL, and navigate cleanly (reloading when URL matches to avoid fragment scrolls).
 */
export async function navigatePostResetBoot(options: CleanBootNavigationOptions): Promise<never> {
  if (options.session) {
    await options.session.close()
    if (!isCleanClosed(options.session.state)) {
      throw new PostResetCloseError(options.session.state)
    }
  }
  const saved = options.rememberMode(options.mode)
  const next = cleanBootUrl(options.href, options.mode, saved, options.shellParam)
  return options.navigate(
    next.href === options.href ? () => options.reload() : () => options.assign(next.href),
  )
}

/** A retry ends the Session attempt. Leaving Reset also retires its runtime file check. */
function resetLoads(observe: ObserveLoad, view: AbortSignal): ObserveLoad {
  if (!observe.file) return observe
  const scoped: ObserveLoad = (owner, load, signal) => observe(owner, load, signal)
  scoped.file = (error, attempt) => observe.file?.(error, AbortSignal.any([attempt, view]))
  return scoped
}

/** Build the Reset workspace state-machine controller bridged to `Session` via `loadSession`. */
export function createResetController(options: ResetControllerOptions): ResetController {
  const loadSessionFn =
    options.loadSession ??
    (async (): Promise<BootSession> => {
      throw new Error('Workspace session loader is unavailable.')
    })
  const subView = new AbortController()
  const observeLoad = resetLoads(options.observeLoad ?? requiredLoad, subView.signal)
  const failure = bootFailure(subView.signal, options.onStaleLoad)

  let state: ResetViewState = { stage: ResetStage.Confirm }
  let inFlight = false
  let session: BootSession | null = null

  const onParentAbort = () => {
    subView.abort()
  }
  options.signal.addEventListener('abort', onParentAbort, { once: true })

  function publish(next: ResetViewState): void {
    state = next
    if (!subView.signal.aborted) options.onStateChange(next)
  }

  function handleState(sessionState: State): void {
    if (subView.signal.aborted) return
    if (state.stage === ResetStage.Failed && session?.state !== sessionState) return
    const next = nextViewForSessionChange(state, sessionState, inFlight)
    if (next) publish(next)
  }

  function attachSession(loaded: BootSession): void {
    if (session === loaded) return
    session = loaded
    loaded.observeLoad = observeLoad
    loaded.onChange = handleState
    subView.signal.addEventListener(
      'abort',
      () => {
        if (loaded.onChange === handleState) loaded.onChange = undefined
        if (loaded.observeLoad === observeLoad) loaded.observeLoad = undefined
      },
      { once: true },
    )
  }

  async function ensureSession(): Promise<BootSession | null> {
    options.onSessionTouched(session)
    if (session) return session
    try {
      const loaded = await loadSessionFn(subView.signal)
      if (subView.signal.aborted) return null
      attachSession(loaded)
      options.onSessionTouched(loaded)
      return loaded
    } catch (cause) {
      await failure.report(cause, (error) => {
        inFlight = false
        publish({ stage: ResetStage.Failed, message: describe(error) })
      })
      return null
    }
  }

  async function runOfflineReset(): Promise<void> {
    if (inFlight || subView.signal.aborted) return
    failure.clear()
    inFlight = true
    publish({
      stage: ResetStage.Running,
      message: session ? DEFAULT_RESETTING_TEXT : DEFAULT_LOADING_TEXT,
    })
    const active = await ensureSession()
    if (!active || subView.signal.aborted) return
    const beforeState = active.state
    publish({ stage: ResetStage.Running, message: DEFAULT_RESETTING_TEXT })
    try {
      const outcome = await active.resetOfflineHome()
      if (subView.signal.aborted) return
      inFlight = false
      publish(classifyResetOutcome(outcome, active.state, beforeState))
    } catch (error) {
      if (subView.signal.aborted) return
      inFlight = false
      publish({ stage: ResetStage.Failed, message: describe(error) })
    }
  }

  async function runSessionAction(
    progressText: string,
    work: (active: BootSession) => Promise<void>,
    onSettled: (active: BootSession) => ResetViewState,
  ): Promise<void> {
    if (inFlight || subView.signal.aborted || !session) return
    const active = session
    inFlight = true
    publish({ stage: ResetStage.Running, message: progressText })
    try {
      await work(active)
      if (subView.signal.aborted) return
      inFlight = false
      publish(onSettled(active))
    } catch (error) {
      if (subView.signal.aborted) return
      inFlight = false
      publish({ stage: ResetStage.Failed, message: describe(error) })
    }
  }

  async function confirmErase(): Promise<void> {
    if (state.stage !== ResetStage.EraseConfirm || !session) return
    options.onSessionTouched(session)
    await runSessionAction(
      DEFAULT_ERASING_TEXT,
      (active) => active.eraseWorkspace({ boot: false }),
      (active) =>
        isCleanClosed(active.state)
          ? { stage: ResetStage.ErasedDone }
          : classifyFailedState(active.state),
    )
  }

  async function closeSession(): Promise<void> {
    await runSessionAction(
      DEFAULT_CLOSING_TEXT,
      (active) => active.close(),
      (active) =>
        isCleanClosed(active.state)
          ? { stage: ResetStage.Failed, message: SESSION_CLOSED_MESSAGE, tone: AlertTone.Warn }
          : classifyFailedState(active.state),
    )
  }

  async function startFresh(): Promise<void> {
    await runSessionAction(
      DEFAULT_RELOADING_TEXT,
      (active) => active.startFresh(),
      (active) => classifyFailedState(active.state),
    )
  }

  async function reloadUpdate(): Promise<void> {
    if (state.stage !== ResetStage.Reload) return
    const failedState = state.sessionState
    await runSessionAction(
      DEFAULT_RELOADING_TEXT,
      (active) => active.reloadUpdate(failedState),
      (active) => classifyFailedState(active.state),
    )
  }

  async function bootTarget(mode: ShellModeValue): Promise<void> {
    if (inFlight || subView.signal.aborted) return
    if (state.stage !== ResetStage.ResetDone && state.stage !== ResetStage.ErasedDone) return
    const previous: ResetDoneStage = state.stage
    const targetLabel =
      mode === ShellMode.Console ? 'Starting /dev/console...' : 'Starting Desktop...'
    inFlight = true
    publish({ stage: ResetStage.Booting, targetLabel, previous })
    try {
      await options.onBoot(mode)
    } catch (error) {
      if (subView.signal.aborted) return
      inFlight = false
      if (error instanceof PostResetCloseError && error.unavailable) {
        publish(reconcileFailureState(error.sessionState, session?.state ?? error.sessionState))
        return
      }
      publish({ stage: previous, bootError: describe(error) })
    }
  }

  return {
    getState: () => state,
    canLeave: () => canLeaveReset(state, inFlight),
    async confirmReset() {
      if (state.stage === ResetStage.Confirm) await runOfflineReset()
    },
    confirmErase,
    async retryReset() {
      if (state.stage !== ResetStage.Failed && state.stage !== ResetStage.ResetFailed) return
      await runOfflineReset()
    },
    closeSession,
    startFresh,
    reloadUpdate,
    bootTarget,
    dispose() {
      options.signal.removeEventListener('abort', onParentAbort)
      subView.abort()
    },
  }
}
