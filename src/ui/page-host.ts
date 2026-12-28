import { cancelEarlyDownloads, rememberPrograms } from '../early/downloads'
import { FailedLoad } from '../session/load'
import { reloadPage } from '../session/reload'
import type { Session } from '../session/session'
import type { ShellReadiness } from '../session/shell-startup'
import { describe, HaltReason, Phase, Remedy, Wait, type State } from '../session/state'
import { TerminalStyles, type TerminalAppearance } from '../terminal/appearance'
import { ConfirmBar, type ConfirmRequestOptions } from './confirm-bar'
import type { ShellHost, ShellOptions, ShellParts, ShellSlots } from './host'
import { bindLiveConfirmations, LiveConfirm, Recovery } from './recovery'
import { connectSession, SessionStart } from './session-start'
import { ShellBinding, conceal } from './shell/binding'
import { PowerMode, type PowerModeValue, type Stage, type StageContext } from './stage'
import { StatusLine } from './status'

/**
 * How long a failed console waits for proof of an update, from its failure. It leaves room for the
 * check of the missing file, and a stalled download cannot hide the failure for longer.
 */
export const UPDATE_PROOF_LIMIT_MS = 5_000

const POWER_CONFIRM: Readonly<Record<PowerModeValue, ConfirmRequestOptions>> = {
  [PowerMode.PowerOff]: {
    id: LiveConfirm.PowerOff,
    title: 'Power off and close open apps?',
    confirmLabel: 'Power off',
    danger: true,
  },
  [PowerMode.Reboot]: {
    id: LiveConfirm.Reboot,
    title: 'Reboot and close open apps?',
    confirmLabel: 'Reboot',
    danger: true,
  },
}

function isLive(state: State): boolean {
  return state.phase === Phase.Ready && !state.closing
}

export interface PageHostInit {
  /** Keep `roots.stage` concealed until the first `attach()`. Defaults to `true`. */
  readonly conceal?: boolean
}

/** Whether either answer is true, as soon as that is known. */
function firstTrue(...answers: readonly Promise<boolean>[]): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  for (const answer of answers) void answer.then((yes) => yes && resolve(true))
  void Promise.all(answers).then((all) => resolve(all.includes(true)))
  return promise
}

/** One page owns the session hooks and the client resources. Only the presentation changes. */
class PageHost<P extends ShellParts> implements ShellHost<P> {
  readonly #page = new AbortController()
  readonly #context: StageContext
  readonly #stage: Stage<P>
  readonly #bar = new ConfirmBar({
    open: (id) => this.#stage.layers?.open(id),
    close: (id) => this.#stage.layers?.close(id),
  })
  readonly #status = new StatusLine()
  readonly #recovery: Recovery
  #binding?: ShellBinding
  #reveal?: () => void
  #starting?: Promise<void>
  #opening?: Promise<void>
  #stageReady?: Promise<void>
  #stagePrepared = false
  #updateOffered = false
  readonly #stageLoad = new AbortController()
  #failedStart?: FailedLoad
  #loading?: Promise<void>
  #closing?: Promise<void>
  #session: Session | undefined
  readonly #startup = new SessionStart(
    (session) => this.#open(session),
    (detail, reload) => {
      if (this.#closing) return
      this.#endBoot()
      cancelEarlyDownloads()
      if (!reload) return this.#recovery.unavailable(detail)
      this.#updateOffered = true
      this.#recovery.updated(detail, reload)
    },
    () => {
      this.#bar.cancelAll()
      return reloadPage()
    },
    () => this.#awaitStageReady(),
  )
  #activeBootId: number | undefined
  #following = false
  #mirrorReset = false

  constructor(
    private readonly options: ShellOptions<P>,
    init?: PageHostInit,
  ) {
    const { roots, target } = options
    if (Object.values(roots).some((root: HTMLElement) => root.ownerDocument !== document))
      throw new Error('Shell roots must belong to this page')
    if (
      roots.stage.parentElement !== roots.main ||
      roots.stage === roots.console ||
      roots.console === roots.terminal ||
      !roots.stage.contains(roots.console) ||
      !roots.console.contains(roots.terminal)
    )
      throw new Error('Missing shell resource area')
    this.#recovery = new Recovery(this.#bar, this.#status, {
      isCurrent: (state) => this.#session?.state === state,
      reload: (state) => void this.#session?.reloadUpdate(state),
      reopen: () => this.#reopen(),
      openBootMenu: options.onBootMenu,
      eraseWorkspace: () => this.#eraseWorkspace(),
      startFresh: () => this.#startFresh(),
      settleFailedReset: (retry) => this.#settleFailedReset(retry),
      report: (message) => this.#report(message),
    })
    const styles = new TerminalStyles(options.terminalAppearance)
    this.#context = {
      roots,
      styles,
      signal: this.signal,
      bar: this.#bar,
      status: this.#status,
      pageKeys: options.pageKeys ?? false,
      session: () => this.#session,
      binding: () => this.#binding,
      enabled: () => this.#enabled(),
      restoreFocus: () => this.#restoreIfFree(),
      setTerminalAppearance: (appearance) => this.setTerminalAppearance(appearance),
      controlChanged: () => this.#binding?.keys.syncControl(),
      shellChanged: (readiness) => this.#shellChanged(readiness),
      report: (message) => this.#report(message),
      notice: (message, init) => this.#recovery.notice(message, init),
      offerUpdate: (session, detail) => {
        if (!this.#closing && session === this.#session) this.#recovery.offer(session, detail)
      },
      power: (mode, confirm, reason) => void this.#power(mode, confirm, reason),
    }
    try {
      this.#stage = target.create(this.#context)
      // Capture detached bounds while the stage's initial layout measurement is still clean.
      if (init?.conceal !== false) this.#reveal = conceal(roots.stage)
      styles.bindBackdrop(roots.stage, this.signal)
    } catch (error) {
      this.#page.abort()
      throw error
    }
    const previous = roots.main.dataset.shell
    roots.main.dataset.shell = target.mode
    this.#page.signal.addEventListener(
      'abort',
      () => {
        if (previous === undefined) delete roots.main.dataset.shell
        else roots.main.dataset.shell = previous
      },
      { once: true },
    )
  }

  get signal(): AbortSignal {
    return this.#page.signal
  }

  subscribeTitle(listener: (suffix?: string) => void): void {
    this.#status.subscribe(({ titleSuffix }) => listener(titleSuffix), this.signal)
  }

  visibleLines(): readonly string[] {
    return this.#stage.visibleLines()
  }

  #enabled(): boolean {
    return this.#binding?.enabled === true && !this.#closing
  }

  attach(slots: ShellSlots, parts: P, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.#closing) throw new Error('The page host is closing')
    if (this.#binding) throw new Error('Shell already presented')
    const { stage } = this.options.roots
    const { status, touchKeys } = slots
    const unavailable = (slot: HTMLElement) =>
      slot.ownerDocument !== stage.ownerDocument || slot.contains(stage) || stage.contains(slot)
    if (
      unavailable(status) ||
      unavailable(touchKeys) ||
      status.contains(touchKeys) ||
      touchKeys.contains(status) ||
      status.childElementCount
    )
      throw new Error('Shell controls need separate leaves outside the stage')
    const view = new ShellBinding(
      slots,
      this.#context,
      (error) => this.#failed(view, error),
      () => this.#stage.keyTarget(),
    )
    const dispose = () => this.#detach(view)
    this.#binding = view
    signal?.addEventListener('abort', dispose, { once: true, signal: view.signal })
    try {
      this.#reveal?.()
      this.#reveal = undefined
      view.mount(this.#stage, parts)
      this.#stage.setInputEnabled(true)
      view.keys.syncControl()
      this.#restoreIfFree()
      view.signal.throwIfAborted()
      return { dispose }
    } catch (error) {
      dispose()
      throw error
    }
  }

  #detach(view: ShellBinding): void {
    if (this.#binding !== view || view.signal.aborted) return
    const { stage } = this.options.roots
    const bounds = stage.getBoundingClientRect()
    try {
      // Invalidate the presenter, document sensors and frame roles before any blur callback.
      view.retire()
      this.#stage.setInputEnabled(false)
      this.#reveal = conceal(stage, bounds)
    } finally {
      this.#binding = undefined
    }
  }

  #failed(view: ShellBinding, error: unknown): void {
    if (view.signal.aborted) return
    if (!view.enabled) throw error
    this.#detach(view)
    const report = this.options.onPresentationError
    if (!report) return this.#report(describe(error))
    // Let the failing update unwind before the host reattaches.
    queueMicrotask(() => {
      if (!this.#closing && !this.#binding) report(error)
    })
  }

  setTerminalAppearance(appearance?: TerminalAppearance): void {
    if (this.#closing) throw new Error('The page host is closing')
    this.#context.styles.set(appearance)
  }

  start(): Promise<void> {
    if (this.#closing) return Promise.reject(new Error('The page host is closing'))
    if (this.#starting) return this.#starting
    if (!this.#binding && !this.#reveal) this.#reveal = conceal(this.options.roots.stage)
    const start = Promise.withResolvers<void>()
    this.#starting = start.promise
    const opening = Promise.withResolvers<void>()
    this.#opening = opening.promise
    const stageReady = this.#opening.then(
      () => this.#prepareShell(),
      (cause: unknown) => this.#stageFailed(cause),
    )
    this.#stageReady = stageReady
    void this.#openStage().then(opening.resolve, opening.reject)
    const loading = this.#closing ? Promise.resolve() : this.#startup.open()
    this.#loading = loading
    void Promise.all([stageReady, loading]).then(
      () => start.resolve(),
      async (error: unknown) => {
        if (this.#closing) return start.resolve()
        await this.#close().catch(start.reject)
        start.reject(error)
      },
    )
    return start.promise
  }

  /**
   * After an update the files of the console, the session or both are gone. Either one proves it, and
   * the console can fail while the session is still loading.
   */
  async #stageFailed(cause: unknown): Promise<void> {
    const load = cause instanceof FailedLoad ? cause : new FailedLoad(cause, Promise.resolve(false))
    if (this.#updateOffered || this.#closing) return load.stop()
    this.#recovery.checkingUpdate()
    const limit = setTimeout(() => this.#endStalledImport(), UPDATE_PROOF_LIMIT_MS)
    const updated = await firstTrue(this.#startup.expired, load.verified)
    clearTimeout(limit)
    if (this.#updateOffered || this.#closing) return load.stop()
    if (updated) return this.#startup.offerReload(load.error)
    this.#keepChecks(load)
    throw load.error
  }

  /** An import that has failed is being checked, and that check has its own limit. */
  #endStalledImport(): void {
    if (!this.#startup.check) this.#startup.dispose()
  }

  /** The checks that are still running belong to the failure from here, not to this host. */
  #keepChecks({ error, late }: FailedLoad): void {
    const { check } = this.#startup
    if (!check) this.#startup.dispose()
    this.#failedStart = new FailedLoad(
      error,
      Promise.resolve(false),
      check ? firstTrue(check, late) : late,
      () => this.#stopChecks(),
    )
  }

  #stopChecks(): void {
    this.#startup.dispose()
    this.#stageLoad.abort()
  }

  /**
   * The failed start with its running checks, once. The caller shows the failure and stops them.
   * Without a caller, `shutdown` stops them.
   */
  takeFailedStart(): FailedLoad | undefined {
    const failed = this.#failedStart
    this.#failedStart = undefined
    return failed
  }

  #prepareShell(): void {
    if (this.#closing || this.#session || this.#updateOffered) return
    this.#stagePrepared = true
    this.#bar.cancelAll()
    this.#awaitShell()
  }

  #awaitStageReady(): Promise<void> | void {
    if (this.#stagePrepared) return
    return this.#stageReady
  }

  async #openStage(): Promise<void> {
    this.#recovery.booting({ message: 'Opening terminal…' })
    if (!this.#closing) await this.#stage.open(this.#stageLoad.signal)
  }

  /** Request close before joining pending setup. Session still owns the drain and final save. */
  shutdown(): Promise<void> {
    this.takeFailedStart()?.stop()
    return this.#close()
  }

  #close(): Promise<void> {
    if (this.#closing) return this.#closing
    const stop = Promise.withResolvers<void>()
    this.#closing = stop.promise
    void this.#shutdown().then(stop.resolve, stop.reject)
    return stop.promise
  }

  async #shutdown(): Promise<void> {
    if (!this.#failedStart) this.#stopChecks()
    if (this.#binding) this.#detach(this.#binding)
    const session = this.#session
    try {
      if (session) {
        await session.close()
        const { phase, haltReason, saveError, message } = session.state
        const failure =
          saveError ??
          (phase !== Phase.Closed || haltReason !== HaltReason.InitExited ? message : undefined)
        if (failure) throw new Error(failure)
        if (phase !== Phase.Closed) throw new Error('Could not close the workspace.')
      }
    } finally {
      await this.#opening?.catch(() => {})
      await this.#loading?.catch(() => {})
      try {
        await this.#stage.dispose()
      } finally {
        this.#reveal?.()
        this.#page.abort()
        this.#session = undefined
      }
    }
  }

  /** Loads the session module, then boots; a failure offers a retry in the confirm bar. */
  async #load(): Promise<void> {
    if (this.#closing || this.#session) return
    this.#bar.cancelAll()
    this.#awaitShell()
    this.#restoreIfFree()
    const loading = this.#startup.open()
    this.#loading = loading
    await loading
  }

  #open(session: Session): void {
    if (this.#closing) return
    this.#session = session
    this.#stage.connected?.(session)
    bindLiveConfirmations(session, this.#bar)
    const { state } = session
    const closed = state.phase === Phase.Closed && !state.closing ? state : undefined
    connectSession(
      session,
      this.options.roots.main.ownerDocument,
      (bytes) => this.#stage.write(bytes),
      {
        desktop: this.options.target.desktop,
        onBeforeLocalConsole: () => {
          this.#stage.clear()
          this.#mirrorReset = false
        },
        onPrimaryExited: (failure) => {
          if (!this.#closing) this.#stage.primaryExited?.(failure)
        },
        onShellStarted: () => this.#recovery.shellStarted(),
        onOutputError: (error) => this.#report(describe(error)),
        onSaveError: (message) => this.#report(message),
        onStopping: async () => this.#stopping(),
        onChange: (next) => {
          // A shutdown published before connection may still be queued for delivery.
          if (next !== closed) this.#changed(next)
        },
      },
      this.signal,
    )
    if (!closed) return this.#changed(session.state)
    if (closed.haltReason || closed.remedy || closed.saveError || closed.message)
      return this.#changed(closed, { replay: true })
    void session.open()
  }

  #changed(state: State, options?: { replay: boolean }): void {
    if (this.#closing) return
    const session = this.#session
    const current = session?.state === state
    if (state.phase !== Phase.Booting) cancelEarlyDownloads()
    this.#stage.setNewTerminalAvailable?.(Boolean(session?.canRequestTerminal))
    if (state.phase === Phase.Following) {
      if (session && current) this.#follow(session)
      return
    }
    if (this.#following) this.#endBoot()
    if (state.closing) return this.#recovery.cancel()
    if (state.phase === Phase.Booting) {
      this.#activeBootId = undefined
      if (!this.#mirrorReset) this.#stage.clear()
      this.#stage.awaitFirst()
      if (current) {
        this.#recovery.booting(state)
        this.#restoreIfFree()
      }
      return
    }
    if (state.phase === Phase.Ready) {
      if (current) this.#ready(state)
      return
    }
    this.#endBoot()
    if (state.phase === Phase.Resetting) {
      this.#bar.cancelAll()
      this.#stage.clear()
      if (current) this.#recovery.resetting()
      return
    }
    if (current) this.#recovery.render(state, options)
  }

  #ready(state: State): void {
    // A save error republishes Ready for the same boot. Do not admit its first shell twice.
    if (state.bootId === undefined || state.bootId === this.#activeBootId) {
      this.#recovery.live(state, this.#stage.shell)
      return
    }
    rememberPrograms()
    this.#activeBootId = state.bootId
    this.#stage.booted(state.bootId)
    this.#recovery.live(state, this.#stage.shell)
    this.#recovery.opened(state)
  }

  #follow(session: Session): void {
    if (!this.#following) this.#endBoot()
    this.#following = true
    const { mirrors } = session
    if (mirrors?.console) this.#mirrorReset = true
    this.#stage.follow(mirrors)
    if (!mirrors) return this.#recovery.render(session.state)
    this.#shellChanged(this.#stage.shell)
  }

  /** A shell is on its way. Typing waits for it from here on. */
  #awaitShell(): void {
    this.#stage.awaitFirst()
    this.#recovery.booting()
  }

  #shellChanged(readiness: ShellReadiness): void {
    const session = this.#session
    if (!session || this.#closing) return
    if (session.state.phase === Phase.Following) {
      if (this.#following && session.mirrors) this.#recovery.following(readiness)
      return
    }
    if (isLive(session.state) && session.state.bootId === this.#activeBootId)
      this.#recovery.live(session.state, readiness)
  }

  #endBoot(): void {
    this.#binding?.keys.endBoot()
    this.#activeBootId = undefined
    this.#following = false
    this.#stage.stopped()
  }

  #stopping(): void {
    this.#stage.setNewTerminalAvailable?.(false)
    this.#recovery.cancel()
    this.#bar.cancelAll()
    this.#endBoot()
  }

  #reopen(): void {
    const session = this.#session
    if (!session) {
      void this.#load()
      return
    }
    this.#bootAgain()
    void session.open()
  }

  #eraseWorkspace(): void {
    this.#bootAgain()
    void this.#session?.eraseWorkspace()
  }

  #startFresh(): void {
    this.#bootAgain()
    void this.#session?.startFresh()
  }

  #bootAgain(): void {
    this.#bar.cancelAll()
    if (!this.#mirrorReset) this.#stage.clear()
    this.#awaitShell()
    this.#restoreIfFree()
  }

  async #settleFailedReset(retry: boolean): Promise<void> {
    const session = this.#session
    if (!session) return
    if (retry) await session.resetHome()
    else await session.close()
  }

  async #power(mode: PowerModeValue, confirm: boolean, reason?: string): Promise<void> {
    const session = this.#session
    if (this.#closing || !session || !isLive(session.state)) return
    if (confirm) {
      const { bootId } = session.state
      const accepted = await this.#bar.request(POWER_CONFIRM[mode]).catch(() => false)
      if (!accepted || this.#closing || !isLive(session.state) || session.state.bootId !== bootId)
        return
    }
    this.#stage.setNewTerminalAvailable?.(false)
    await session.requestPowerAction(mode, undefined, reason)
  }

  #report(message: string): void {
    if (!this.#following && this.#stage.notice?.(message)) return
    this.#recovery.notice(message)
  }

  #restoreIfFree(): void {
    const doc = this.options.roots.main.ownerDocument
    if (!this.#enabled() || doc.activeElement !== doc.body) return
    const state = this.#session?.state
    if (state?.wait === Wait.Retirement || state?.remedy === Remedy.Unavailable) return
    this.#stage.restoreFocus()
  }
}

export function createShellHost<P extends ShellParts>(
  options: ShellOptions<P>,
  init?: PageHostInit,
) {
  return new PageHost(options, init)
}
