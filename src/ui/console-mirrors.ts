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
  view?: View
  port?: NonNullable<ReturnType<MirroredTerminalOffer['open']>>
  target?: KeyTarget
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
    return this.#entries.length > 1
  }

  get shell(): ShellReadiness {
    const selected = this.#selected
    if (!selected || !this.#current(selected)) return ShellReadiness.Ended
    return readiness(selected)
  }

  visibleLines(): readonly string[] {
    const selected = this.#selected
    if (!selected || !this.#current(selected)) return []
    return selected.view?.visibleLines() ?? []
  }

  keyTarget(): KeyTarget | undefined {
    const selected = this.#selected
    if (selected && this.#accepts(selected)) return selected.target
  }

  #current(entry: Mirror): boolean {
    const session = this.context.session()
    if (session?.state.phase !== Phase.Following || !this.#entries.includes(entry)) return false
    const { grant } = entry
    if ('ready' in grant) return session.mirrors?.console === grant
    return Boolean(session.mirrors?.extras.includes(grant))
  }

  #accepts(entry: Mirror): boolean {
    return (
      entry === this.#selected &&
      !entry.mount.inert &&
      this.#current(entry) &&
      readiness(entry) === ShellReadiness.Ready
    )
  }

  follow(primary: View, mirrors?: MirrorSet): void {
    const { terminal } = this.context.roots
    if (!this.#primary) {
      this.#primary = primary
      primary.setInputEnabled(false)
      terminal.inert = true
      terminal.style.visibility = HIDDEN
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
    const selected = this.#selected
    if (selected && next.includes(selected)) return this.changed()
    this.#select(next[0])
  }

  #create(grant: Grant, primary: View): Mirror {
    const { terminal, console } = this.context.roots
    if ('ready' in grant) {
      const entry = { grant, mount: terminal, view: primary }
      void grant.ready.then(() => this.#replayed(entry))
      return entry
    }
    const mount = terminal.ownerDocument.createElement('div')
    mount.className = MOUNT_CLASS
    mount.inert = true
    mount.style.visibility = HIDDEN
    console.append(mount)
    const entry = { grant, mount }
    this.#track(this.#open(entry, grant))
    return entry
  }

  async #open(entry: Mirror, offer: MirroredTerminalOffer): Promise<void> {
    const { signal, styles } = this.context
    const enabled = () => this.context.enabled() && this.#accepts(entry)
    try {
      const view = await openConsole(entry.mount, {
        styles,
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
      const port = bindMirror(offer, view, false, () => this.#replayed(entry))
      if (!port) return this.#remove(entry)
      entry.port = port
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
    if (this.#selected === entry) this.#select(this.#entries[0])
    else this.changed()
  }

  #replayed(entry: Mirror): void {
    // A grant already replayed when it was selected has its target and focus.
    if (entry !== this.#selected || !entry.mount.inert || !this.#current(entry)) return
    this.#select(entry)
  }

  cycle(delta: -1 | 1): boolean {
    if (!this.#selected || !this.canCycle || !this.context.enabled()) return false
    const entries = this.#entries.filter((entry) => this.#current(entry))
    if (entries.length < 2) return false
    const index = entries.indexOf(this.#selected)
    if (index < 0) return false
    const next = entries[(index + delta + entries.length) % entries.length]!
    // Release only the editor that requested the switch. If replay is still pending,
    // its eventual focus check will respect a new edit or presentation.
    const binding = this.context.binding()
    modeEditor(this.context.roots.main.ownerDocument)?.blur()
    if (binding === this.context.binding() && this.#current(next)) this.#select(next)
    return true
  }

  #select(next?: Mirror): void {
    this.#focus?.abort()
    const previous = this.#selected
    this.#selected = next
    if (previous && previous !== next && this.#entries.includes(previous)) this.#hide(previous)
    if (!next) return this.changed()
    const { mount, grant, view } = next
    mount.style.visibility = ''
    mount.inert = readiness(next) !== ShellReadiness.Ready
    if (view && !mount.inert) {
      next.target = { mount, grant, keys: view.keys, focus: view.focus }
      view.setInputEnabled(this.context.enabled())
    }
    this.changed()
    if (this.keyTarget()) this.restoreFocus()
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

  #hide(entry: Mirror): void {
    entry.view?.setInputEnabled(false)
    entry.mount.inert = true
    entry.mount.style.visibility = HIDDEN
  }

  #retire(entry: Mirror): void {
    this.#hide(entry)
    if (entry.view === this.#primary) return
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
    this.#primary = undefined
    const { terminal } = this.context.roots
    terminal.inert = false
    terminal.style.visibility = ''
  }

  async dispose(): Promise<void> {
    this.leave()
    await Promise.allSettled(this.#pending)
  }
}
