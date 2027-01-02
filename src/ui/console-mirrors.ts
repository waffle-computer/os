import type { MirroredTerminalOffer, MirrorSet } from '../session/session'
import { ShellReadiness, type ShellSignal } from '../session/shell-startup'
import { describe, Phase } from '../session/state'
import type { View } from '../terminal/terminal'
import type { KeyTarget } from './accessory'
import { openConsole } from './console-terminal'
import { focusReplayed } from './replay-focus'
import { modeEditor } from './shell/controls'
import type { StageContext } from './stage'
import { bindMirror } from './terminal-mirror'

const MOUNT_CLASS = 'wos-terminal-mount'
const HIDDEN = 'hidden'

type Grant = ShellSignal | MirroredTerminalOffer

interface Mirror {
  readonly grant: Grant
  readonly mount: HTMLElement
  readonly lifetime?: AbortController
  view?: View
  port?: NonNullable<ReturnType<MirroredTerminalOffer['open']>>
  shown?: KeyTarget & { readonly grant: AbortSignal }
}

function readiness({ grant, port }: Mirror) {
  if ('ready' in grant) return grant.readiness
  return port?.io.readiness ?? ShellReadiness.Starting
}

/** The session owns the grants. Selection and a text view for each offer live here. */
export class ConsoleMirrors {
  readonly #pending = new Set<Promise<void>>()
  #primary?: View
  #entries: Mirror[] = []
  #selected?: Mirror
  #focus?: AbortController
  #uncover?: () => void

  constructor(
    private readonly context: StageContext,
    private readonly changed: () => void,
  ) {}

  get following(): boolean {
    return Boolean(this.#primary)
  }

  get hasConsole(): boolean {
    return this.#entries.some(({ view }) => view === this.#primary)
  }

  get consoleSelected(): boolean {
    return this.#selected?.view === this.#primary
  }

  get canCycle(): boolean {
    return Boolean(this.#destination(1))
  }

  get shell(): ShellReadiness {
    const selected = this.#selected
    if (!selected || !this.#current(selected)) return ShellReadiness.Ended
    return readiness(selected)
  }

  visibleLines(): readonly string[] {
    const selected = this.#selected
    if (!selected || !this.#presented(selected)) return []
    return selected.view?.visibleLines() ?? []
  }

  keyTarget(): KeyTarget | undefined {
    const selected = this.#selected
    if (selected && this.#accepts(selected)) return selected.shown
  }

  #current(entry: Mirror): boolean {
    const session = this.context.session()
    if (session?.state.phase !== Phase.Following || !this.#entries.includes(entry)) return false
    const { grant } = entry
    if ('ready' in grant) return session.mirrors?.console === grant
    return Boolean(session.mirrors?.extras.includes(grant))
  }

  #selectable(entry: Mirror): boolean {
    return readiness(entry) !== ShellReadiness.Ended && this.#current(entry)
  }

  #presented(entry: Mirror) {
    const { shown, view } = entry
    if (entry !== this.#selected || !shown || shown.grant.aborted) return
    if (view?.grant !== shown.grant || readiness(entry) === ShellReadiness.Starting) return
    if (this.#current(entry)) return shown
  }

  #accepts(entry: Mirror): boolean {
    return (
      !entry.mount.inert &&
      readiness(entry) === ShellReadiness.Ready &&
      Boolean(this.#presented(entry))
    )
  }

  follow(primary: View, mirrors?: MirrorSet): void {
    const { terminal } = this.context.roots
    if (!this.#primary) {
      this.#primary = primary
      primary.setInputEnabled(false)
      terminal.inert = true
      terminal.style.visibility = HIDDEN
      this.uncover()
    }
    const retained = new Map(this.#entries.map((entry) => [entry.grant, entry]))
    const next: Mirror[] = []
    const take = (grant: Grant) => {
      next.push(retained.get(grant) ?? this.#create(grant, primary))
      retained.delete(grant)
    }
    if (mirrors?.console) take(mirrors.console)
    for (const offer of mirrors?.extras ?? []) take(offer)
    this.#entries = next
    for (const entry of retained.values()) this.#retire(entry)
    this.#select()
  }

  #create(grant: Grant, primary: View): Mirror {
    const { terminal, console } = this.context.roots
    // Session.onChange delivers both starts and completed catch-ups for the primary.
    if ('ready' in grant) return { grant, mount: terminal, view: primary }
    const mount = terminal.ownerDocument.createElement('div')
    mount.className = MOUNT_CLASS
    mount.inert = true
    mount.style.visibility = HIDDEN
    console.append(mount)
    const entry = { grant, mount, lifetime: new AbortController() }
    this.#track(this.#open(entry, grant, entry.lifetime.signal))
    return entry
  }

  async #open(entry: Mirror, offer: MirroredTerminalOffer, signal: AbortSignal): Promise<void> {
    const enabled = () => this.context.enabled() && this.#accepts(entry)
    try {
      const view = await openConsole(entry.mount, {
        styles: this.context.styles,
        signal,
        inputEnabled: enabled,
        attached: enabled,
        canReply: () => false,
        writeReply: () => Promise.resolve(),
        writeInput: (bytes) => (enabled() ? entry.port!.io.send(bytes) : Promise.resolve()),
        resize: (cols, rows) => {
          if (this.#current(entry)) entry.port?.io.resize(cols, rows)
        },
        controlChanged: () => this.context.controlChanged(),
        report: (message) => {
          if (this.#current(entry)) this.context.report(message)
        },
      })
      if (!this.#current(entry)) return view.dispose()
      entry.view = view
      const changed = () => {
        if (!this.#current(entry)) return
        if (entry === this.#selected) this.#select()
        else if (readiness(entry) === ShellReadiness.Ended) this.changed()
      }
      const port = bindMirror(offer, view, false, changed)
      if (!port) return this.#remove(entry)
      if (!this.#current(entry)) return port.close()
      entry.port = port
      changed()
    } catch (error) {
      if (!this.#current(entry)) return
      this.#remove(entry)
      offer.close()
      this.context.report(describe(error))
    }
  }

  #remove(entry: Mirror): void {
    this.#entries = this.#entries.filter((other) => other !== entry)
    this.#retire(entry)
    if (this.#selected === entry) this.#select()
    else this.changed()
  }

  /** Keep the selected terminal's place in the cycle even while its final write drains. */
  #destination(delta: -1 | 1): Mirror | undefined {
    const selected = this.#selected
    const entries = this.#entries
    if (!selected || entries.length < 2 || !this.#current(selected)) return
    const index = entries.indexOf(selected)
    for (let step = 1; step < entries.length; step++) {
      const candidate = entries[(index + delta * step + entries.length) % entries.length]!
      if (this.#selectable(candidate)) return candidate
    }
  }

  cycle(delta: -1 | 1): boolean {
    if (!this.context.enabled()) return false
    const selected = this.#selected
    const next = this.#destination(delta)
    if (!next) return false
    // Release only the editor that requested the switch. If replay is still pending,
    // its eventual focus check will respect a new edit or presentation.
    const binding = this.context.binding()
    modeEditor(this.context.roots.main.ownerDocument)?.blur()
    if (binding === this.context.binding() && selected === this.#selected && this.#selectable(next))
      this.#select(next)
    return true
  }

  #select(next = this.#selected): void {
    const previous = this.#selected
    const shown = next && this.#presented(next)
    if (next && shown) {
      if (readiness(next) === ShellReadiness.Ended) this.#drain(next, shown.grant)
      return this.changed()
    }
    if (!next || !this.#selectable(next))
      next = this.#entries.find((entry) => this.#selectable(entry))
    this.#focus?.abort()
    this.#selected = next
    if (previous && previous !== next && this.#entries.includes(previous)) this.#hide(previous)
    if (next !== this.#selected) return
    if (!next) return this.changed()
    if (!this.#current(next)) return
    const { mount, view } = next
    const parser = view?.grant
    if (!view || !parser || parser.aborted || readiness(next) !== ShellReadiness.Ready) {
      this.#hide(next)
      return this.changed()
    }
    const target = { mount, grant: parser, keys: view.keys, focus: view.focus }
    next.shown = target
    mount.style.visibility = ''
    mount.inert = false
    view.setInputEnabled(this.context.enabled())
    this.changed()
    if (this.keyTarget() === target) this.restoreFocus()
  }

  restoreFocus(): void {
    this.#focus?.abort()
    const binding = this.context.binding()
    const target = this.keyTarget()
    if (!binding || !target) return
    const { mount, focus } = target
    const doc = mount.ownerDocument
    const eligible = () => {
      if (!this.context.enabled() || this.context.bar.visible) return false
      if (this.context.binding() !== binding || this.keyTarget() !== target) return false
      return (
        !doc.activeElement || doc.activeElement === doc.body || mount.contains(doc.activeElement)
      )
    }
    if (!eligible()) return
    this.#focus = new AbortController()
    focusReplayed(mount, binding.signal, eligible, focus, this.#focus)
  }

  setInputEnabled(enabled: boolean): void {
    if (!enabled) this.#focus?.abort()
    this.#selected?.view?.setInputEnabled(enabled && Boolean(this.keyTarget()))
  }

  /** A final delivery can finish on this parser. Never reveal a replacement during the drain. */
  #drain(entry: Mirror, parser: AbortSignal): void {
    if (entry.mount.inert) return
    this.#focus?.abort()
    parser.addEventListener(
      'abort',
      () => {
        if (entry === this.#selected && entry.shown?.grant === parser) this.#select()
      },
      { once: true, signal: this.context.signal },
    )
    entry.mount.inert = true
    entry.view?.setInputEnabled(false)
  }

  #hide(entry: Mirror): void {
    entry.shown = undefined
    entry.view?.setInputEnabled(false)
    entry.mount.inert = true
    entry.mount.style.visibility = HIDDEN
  }

  #retire(entry: Mirror): void {
    this.#hide(entry)
    if (entry.view === this.#primary) return
    entry.lifetime?.abort()
    entry.mount.remove()
    if (!entry.port) return entry.view?.dispose()
    this.#track(entry.port.close().finally(() => entry.view?.dispose()))
  }

  #track(operation: Promise<void>): void {
    this.#pending.add(operation)
    void operation.then(
      () => this.#pending.delete(operation),
      (error: unknown) => {
        this.#pending.delete(operation)
        if (!this.context.signal.aborted) this.context.report(describe(error))
      },
    )
  }

  leave(): void {
    if (!this.#primary) return
    this.#focus?.abort()
    this.#selected = undefined
    const entries = this.#entries
    this.#entries = []
    for (const entry of entries) {
      if (entry.view !== this.#primary) this.#retire(entry)
    }
    // Firefox can defer the blur of an idle field past the promoted shell's focus.
    const keepIdleFocus = this.context.session()?.state.phase === Phase.Booting
    this.#primary.setInputEnabled(false, { keepIdleFocus })
    const { terminal } = this.context.roots
    // The retired picture must disappear, but the local boot borrows this same textarea.
    // Visibility or inert would prevent it taking early input while the last write drains.
    if (this.#primary.grant) {
      const { opacity } = terminal.style
      terminal.style.opacity = '0'
      this.#uncover = () => {
        terminal.style.opacity = opacity
      }
    }
    this.#primary = undefined
    terminal.inert = false
    terminal.style.visibility = ''
  }

  uncover(): void {
    this.#uncover?.()
    this.#uncover = undefined
  }

  async dispose(): Promise<void> {
    this.leave()
    this.uncover()
    await Promise.allSettled(this.#pending)
  }
}
