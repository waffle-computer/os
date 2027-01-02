import { PageLoad } from '../../scripts/update-contract'
import type { MirrorSet, Session, ShellFailure } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { describe, Phase } from '../session/state'
import type { TerminalDisplay } from '../session/terminal-display'
import { PromptReader } from '../session/terminals/prompt-reader'
import { ShellMode } from '../shell-mode'
import type { HostedKeys } from '../shortcuts'
import type { View } from '../terminal/terminal'
import { requiredLoad } from '../update/load'
import type { KeyTarget } from './accessory'
import { ConsoleMirrors } from './console-mirrors'
import { openConsole } from './console-terminal'
import { EarlyField } from './early-field'
import { EarlyInput } from './early-input'
import type { ConsoleParts, ShellTarget } from './host'
import { defaultPrompts, defaultTouchKeys } from './shared-defaults'
import { ConsoleUi } from './shell/console-mode'
import { noControls } from './shell/controls'
import type { ConsoleModeModel } from './shell/parts'
import { PowerMode, type Stage, type StageBinding, type StageContext } from './stage'
import { consoleFailed } from './terminal-failure'

export const consoleTarget: ShellTarget<ConsoleParts> = {
  mode: ShellMode.Console,
  defaults: { prompts: defaultPrompts, touchKeys: defaultTouchKeys, consoleMode: noControls },
  create: (context) => new ConsoleStage(context),
}

/** One persistent /dev/console display. Only the session can start or replace its shell. */
class ConsoleStage implements Stage<ConsoleParts> {
  readonly #mirrors: ConsoleMirrors
  #ui?: ConsoleUi
  #view?: View
  #field?: EarlyField
  #first?: EarlyInput
  /** A primary mirror can still be writing keyboard modes until the session drains it. */
  #resetPending = false
  #bootId?: number
  #shell: ShellReadiness = ShellReadiness.Starting

  constructor(private readonly context: StageContext) {
    this.#mirrors = new ConsoleMirrors(context, () => this.#changed(this.#mirrors.shell))
  }

  get shell(): ShellReadiness {
    return this.#shell
  }

  present(binding: StageBinding, parts: ConsoleParts): HostedKeys {
    const ui = new ConsoleUi(
      this.context,
      binding,
      {
        model: () => this.#model(),
        focus: () => this.keyTarget()?.focus(),
        cycle: (delta) => this.#mirrors.cycle(delta),
      },
      parts.consoleMode,
    )
    this.#ui = ui
    binding.signal.addEventListener(
      'abort',
      () => {
        if (this.#ui === ui) this.#ui = undefined
      },
      { once: true },
    )
    this.#renderKeys(binding)
    return ui.keys
  }

  #model(): ConsoleModeModel {
    const { following, hasConsole, consoleSelected, canCycle } = this.#mirrors
    return {
      live: following ? Boolean(this.context.session()?.mirrors) : this.#bootId !== undefined,
      following,
      consoleAvailable: !following || hasConsole,
      consoleInFront: !following || consoleSelected,
      canCycle,
      readiness: this.#shell,
      status: this.context.status.get().text,
    }
  }

  #renderKeys(binding = this.context.binding()): void {
    if (!binding || binding.signal.aborted) return
    const available = Boolean(this.keyTarget()) || this.#mirrors.canCycle
    binding.keys.render({ available, held: false, suspended: false })
  }

  #changed(shell: ShellReadiness): void {
    const changed = this.#shell !== shell
    this.#shell = shell
    this.#renderKeys()
    this.#ui?.render()
    if (changed) this.context.shellChanged(shell)
  }

  async open(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.awaitFirst()
    this.context.restoreFocus()
    const { roots, styles } = this.context
    const open = () =>
      openConsole(roots.terminal, {
        prompt: () =>
          new PromptReader((request) => this.context.session()?.renderPrompt?.(request)),
        styles,
        signal,
        inputEnabled: () => this.context.enabled() && Boolean(this.#source()),
        attached: () => (!this.#resetPending || this.#mirrors.following) && Boolean(this.#source()),
        resize: (cols, rows) => this.context.session()?.resize(cols, rows),
        writeInput: (bytes) => this.#writeInput(bytes),
        canReply: () => {
          const session = this.context.session()
          return (
            !this.#resetPending &&
            Boolean(session?.attached && session.state.phase !== Phase.Following)
          )
        },
        writeReply: (bytes) => this.context.session()?.writeReply(bytes) ?? Promise.resolve(),
        controlChanged: () => this.context.controlChanged(),
        report: (message) => this.context.report(message),
      })
    const view = await requiredLoad(PageLoad.TextTerminal, open, signal).catch((error: unknown) => {
      this.stopped()
      throw error
    })
    if (signal.aborted) {
      view.dispose()
      return
    }
    this.#view = view
    view.setInputEnabled(this.context.enabled())
    this.#field?.handTo(view)
    this.#field = undefined
    this.#renderKeys()
  }

  /** Handover may encode already accepted typing while the presentation is detached. */
  #source() {
    const session = this.context.session()
    if (this.#mirrors.following) {
      if (this.#mirrors.consoleSelected) return this.#mirrors.keyTarget()
      return
    }
    if (session?.state.phase === Phase.Following) return
    if (this.#first) return this.#first
    if (this.#bootId === undefined) return
    if (session?.state.phase !== Phase.Ready || session.state.bootId !== this.#bootId) return
    if (session.attached && !session.state.closing && this.#shell !== ShellReadiness.Ended)
      return session
  }

  async #writeInput(bytes: Uint8Array): Promise<void> {
    const source = this.#source()
    if (!source) return
    try {
      if (source instanceof EarlyInput) return await source.write(bytes)
      await this.context.session()?.writeInput(bytes)
    } catch (error) {
      if (source === this.#source()) throw error
    }
  }

  connected(session: Session): void {
    const { cols, rows } = this.#view!.proposal()
    session.resize(cols, rows)
  }

  get output(): TerminalDisplay {
    return this.#view!
  }

  clear(): void {
    const view = this.#view
    if (!view) return
    const reset = () => {
      view.clear()
      this.#mirrors.uncover()
      this.#resetPending = false
    }
    if (!this.#field) return reset()
    this.#field.handTo(view, reset)
    this.#field = undefined
    this.#renderKeys()
  }

  visibleLines(): readonly string[] {
    if (this.#mirrors.following) return this.#mirrors.visibleLines()
    if (this.#resetPending) return []
    return this.#view?.visibleLines() ?? []
  }

  keyTarget(): KeyTarget | undefined {
    if (this.#mirrors.following) return this.#mirrors.keyTarget()
    if (this.#source()) return this.#field ?? this.#view
  }

  restoreFocus(): void {
    if (!this.context.enabled()) return
    if (this.#mirrors.following) return this.#mirrors.restoreFocus()
    this.keyTarget()?.focus()
  }

  setInputEnabled(enabled: boolean): void {
    if (!enabled) this.#field?.retireInput()
    if (this.#mirrors.following) this.#mirrors.setInputEnabled(enabled)
    else this.#view?.setInputEnabled(enabled)
    if (enabled) this.#renderKeys()
  }

  awaitFirst(): void {
    if (this.#first) return
    this.#first = new EarlyInput()
    if (!this.#view || this.#resetPending) {
      this.#field = new EarlyField(
        this.context.roots.terminal,
        this.#first,
        () => this.context.enabled(),
        undefined,
        this.#view,
      )
    }
    this.#view?.setInputEnabled(this.context.enabled())
    this.#changed(ShellReadiness.Starting)
  }

  booted(bootId: number): void {
    const session = this.context.session()
    if (!session || this.#bootId === bootId) return
    this.#bootId = bootId
    const first = this.#first
    this.#first = undefined
    const current = () =>
      this.#bootId === bootId &&
      session.state.phase === Phase.Ready &&
      session.state.bootId === bootId
    void first
      ?.deliver((bytes) => session.writeInput(bytes))
      .catch((error: unknown) => {
        if (current()) this.context.report(describe(error))
      })
    const shell = session.console
    this.#changed(shell.readiness)
    void shell.ready.then(() => {
      if (current() && this.#shell === ShellReadiness.Starting) this.#changed(shell.readiness)
    })
  }

  primaryExited(failure?: ShellFailure): void {
    this.#changed(ShellReadiness.Ended)
    this.context.power(PowerMode.PowerOff, false, failure && consoleFailed(failure))
  }

  follow(mirrors: MirrorSet | undefined): void {
    this.#discard()
    if (mirrors?.console) this.#resetPending = true
    this.#mirrors.follow(this.#view!, mirrors)
  }

  #discard(): void {
    this.#bootId = undefined
    this.#first?.discard()
    this.#first = undefined
    this.#field?.remove()
    this.#field = undefined
  }

  stopped(): void {
    if (!this.#mirrors.following && this.#bootId === undefined && !this.#first) return
    if (this.#mirrors.following) this.#mirrors.leave()
    else this.#view?.setInputEnabled(false)
    this.#discard()
    this.#changed(ShellReadiness.Starting)
  }

  async dispose(): Promise<void> {
    this.#discard()
    await this.#mirrors.dispose()
    this.#view?.dispose()
    this.#view = undefined
  }
}
