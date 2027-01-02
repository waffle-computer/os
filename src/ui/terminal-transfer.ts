import type { View } from '../terminal/terminal'
import { DestinationKind, MAIN_OUTPUT, WmCommandKind, type OutputDrop, type WmCommand } from '../wm'
import type { EarlyField } from './early-field'
import {
  hasExpectedMount,
  isSelectedOnOutput,
  type DesktopOutput,
  type OutputRetirementParticipant,
} from './shell/outputs'
import type { ShellWm } from './shell/wm'

const MOUNT_CLASS = 'wos-terminal-mount'
const STAGING = 'is-staging'
const COVERED = 'is-covered'
/** How long a terminal that is out of sight keeps its picture. */
const KEEP_PICTURE_MS = 10_000

export function terminalMount(doc: Document, id: string) {
  const mount = doc.createElement('div')
  mount.className = MOUNT_CLASS
  mount.dataset.terminalId = id
  return mount
}

/** Makes a staged mount the one of terminal `id`. */
export function adoptMount(mount: HTMLElement, id: string) {
  mount.className = MOUNT_CLASS
  mount.dataset.terminalId = id
  mount.inert = false
  return mount
}

/** The presentation fields on the running terminal record. */
export interface TerminalClient {
  readonly id: string
  mount: HTMLElement
  field: EarlyField | undefined
  view: View | undefined
  move?: Move
  placeholder?: HTMLElement
  /** The timer that takes a hidden terminal's picture. */
  hiding?: number
}

interface Move {
  readonly owner: AbortController
  readonly source: DesktopOutput
  readonly target: DesktopOutput
  readonly original: HTMLElement
  readonly candidate: HTMLElement
  readonly drop?: OutputDrop
  readonly recovery: boolean
  focus: boolean
  proposal?: () => void
}

/** A mount for a terminal that is made ready out of sight. */
export function stage(target: Pick<DesktopOutput, 'stage'>) {
  const mount = target.stage.ownerDocument.createElement('div')
  mount.className = MOUNT_CLASS
  mount.classList.add(COVERED)
  mount.classList.add(STAGING)
  mount.inert = true
  target.stage.append(mount)
  return mount
}

/** A hidden opener can retain the execution but cannot prepare the replacement surface yet. */
function foreground(doc: Document, signal: AbortSignal) {
  signal.throwIfAborted()
  const visible = Promise.withResolvers<void>()
  const show = () => {
    if (!doc.hidden) visible.resolve()
  }
  const cancel = () => visible.reject(signal.reason)
  doc.addEventListener('visibilitychange', show, { signal })
  signal.addEventListener('abort', cancel, { once: true })
  return visible.promise.finally(() => {
    signal.removeEventListener('abort', cancel)
    doc.removeEventListener('visibilitychange', show)
  })
}

/** A dead document cannot supply a frame to complete an outstanding preparation. */
function prepare(view: View, signal: AbortSignal) {
  signal.throwIfAborted()
  const lost = Promise.withResolvers<never>()
  const cancel = () => lost.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  return Promise.race([view.prepare(), lost.promise]).finally(() =>
    signal.removeEventListener('abort', cancel),
  )
}

interface TransferHost extends Pick<ShellWm, 'engine' | 'views'> {
  readonly outputs: Pick<ShellWm['outputs'], 'main' | 'get' | 'registerRetirement'>
}

/** Only the client record can authorize either half of a mount exchange. */
export class TerminalTransfers implements OutputRetirementParticipant {
  readonly #listeners = new Set<() => void>()
  readonly #retiring = new Set<TerminalClient>()

  constructor(
    private readonly wm: TransferHost,
    private readonly clients: ReadonlyMap<string, TerminalClient>,
    private readonly enabled: (id: string) => boolean,
  ) {
    const { outputs, views } = wm
    outputs.registerRetirement(this, outputs.main.lifetime)
    views.onShownChange((id) => this.followShown(id), outputs.main.lifetime)
    outputs.main.lifetime.addEventListener('abort', () => this.#retiring.clear(), { once: true })
  }

  /**
   * A terminal in a hidden or covered window keeps its picture for a while, so that going back and
   * forth between windows costs nothing.
   */
  followShown(id: string): void {
    const term = this.clients.get(id)
    const page = this.wm.outputs.main.stage.ownerDocument.defaultView
    if (!term?.view || !page) return
    this.cancelRelease(term)
    if (this.wm.views.isShown(id)) return this.#show(term)
    term.hiding = page.setTimeout(() => this.releaseHidden(term), KEEP_PICTURE_MS)
  }

  /** Also for a window that is gone, since the next boot can give its id to another one. */
  cancelRelease(term: TerminalClient): void {
    this.wm.outputs.main.stage.ownerDocument.defaultView?.clearTimeout(term.hiding)
    term.hiding = undefined
  }

  #show(term: TerminalClient): void {
    if (!this.#moves(term)) term.view?.show()
  }

  /** A move draws the terminal itself. */
  #moves(term: TerminalClient): boolean {
    return term.move !== undefined || term.placeholder !== undefined
  }

  /**
   * Another desktop's terminals keep their pictures: when that desktop closes they come back here,
   * and only a terminal with a picture can move.
   */
  releaseHidden(term: TerminalClient): void {
    if (this.clients.get(term.id) !== term) return
    if (!term.view || this.#moves(term) || this.wm.views.isShown(term.id)) return
    if (this.wm.outputs.main.stage.contains(term.mount)) term.view.release()
  }

  subscribe(listener: () => void, signal: AbortSignal): void {
    if (signal.aborted) return
    const notify = () => {
      if (!signal.aborted) listener()
    }
    this.#listeners.add(notify)
    signal.addEventListener('abort', () => this.#listeners.delete(notify), { once: true })
  }

  changed(): void {
    for (const listener of Array.from(this.#listeners)) listener()
  }

  /** A new parser starts in the last registered mount, never a pending destination. */
  restart(term: TerminalClient): void {
    if (this.clients.get(term.id) !== term) return
    this.wm.views.invalidateOutputDrops(term.id, term.mount)
    const move = term.move
    term.move = undefined
    move?.owner.abort()
    if (!hasExpectedMount(this.wm.views, term.id, term.mount)) return
    if (term.placeholder === term.mount) {
      term.mount.replaceChildren()
      adoptMount(term.mount, term.id)
      term.placeholder = undefined
    }
    if (term.mount === move?.candidate) {
      term.placeholder = undefined
      term.mount.classList.remove(COVERED)
    }
  }

  /** Keep the source proposal until the final placement has survived preparation. */
  propose(term: TerminalClient, send: () => void): void {
    if (this.clients.get(term.id) !== term || term.view?.grant?.aborted) return
    const move = term.move
    if (move && term.mount === move.candidate) {
      move.proposal = send
      return
    }
    if (!term.placeholder && !move) send()
  }

  available(id: string, mount: HTMLElement): boolean {
    const term = this.clients.get(id)
    return (
      term?.view !== undefined &&
      !term.field &&
      !term.move &&
      !term.placeholder &&
      term.mount === mount &&
      hasExpectedMount(this.wm.views, id, mount) &&
      this.enabled(id)
    )
  }

  /** The chooser captures the client and exact mount, including across reboots and id reuse. */
  choose(id: string, mount: HTMLElement, destination: DesktopOutput): void {
    const { engine } = this.wm
    const source = engine.get(id)?.output
    if (
      engine.focusedId === null ||
      !source ||
      source === destination.id ||
      !this.available(id, mount)
    )
      return
    if (!destination.current() || !this.#selected(source, id)) return
    if (engine.focusedId !== id) this.wm.views.runUserCommands([{ kind: WmCommandKind.Focus, id }])
    this.#move(id, mount, source, destination)
  }

  #selected(output: string, id: string) {
    return isSelectedOnOutput(this.wm.engine, output, id)
  }

  drop(drop: OutputDrop): void {
    const target = this.wm.outputs.get(drop.destination)
    if (target) this.#move(drop.windowId, drop.mount, drop.source, target, drop)
  }

  #move(id: string, mount: HTMLElement, from: string, target: DesktopOutput, drop?: OutputDrop) {
    const { engine, outputs } = this.wm
    const source = outputs.get(from)
    if (!source?.current() || !target.current() || source === target) return
    if (drop && !drop.valid()) return
    const term = this.clients.get(id)
    if (!term || !this.available(id, mount) || engine.focusedId !== id || !this.#selected(from, id))
      return
    if (engine.get(id)?.output !== from || !source.stage.contains(mount)) return
    void this.#start(term, source, target, drop)
  }

  async #start(
    term: TerminalClient,
    source: DesktopOutput,
    target: DesktopOutput,
    drop?: OutputDrop,
  ) {
    const view = term.view!
    const grant = view.grant
    const move: Move = {
      source,
      target,
      drop,
      owner: new AbortController(),
      original: term.mount,
      candidate: stage(target),
      recovery: Boolean(term.placeholder),
      focus: this.wm.engine.focusedId === term.id,
    }
    term.move = move
    this.#watchRequest(move)
    this.changed()
    let switched = false
    try {
      const doc = target.stage.ownerDocument
      if (move.recovery && doc.hidden) await foreground(doc, move.owner.signal)
      move.owner.signal.throwIfAborted()
      await view.moveTo(move.candidate, move.owner.signal)
      switched = true
      if (!this.#owns(term, move)) return
      view.covered()
      this.#install(term, move)
      const lifetime = grant ? AbortSignal.any([target.lifetime, grant]) : target.lifetime
      await prepare(view, lifetime)
      this.#confirm(term, move)
      view.reveal()
      if (!this.#owns(term, move)) return
      move.candidate.classList.remove(COVERED)
      move.candidate.inert = false
      term.placeholder = undefined
      move.proposal?.()
      if (this.#owns(term, move)) this.#focus(term, move)
    } catch {
      if (!this.#owns(term, move)) return
      if (switched && !this.#retiring.has(term)) this.#park(term)
      if (move.recovery) this.#retry(term)
      else if (!term.placeholder && !this.#retiring.has(term)) this.#focus(term, move)
    } finally {
      move.owner.abort()
      if (term.mount !== move.candidate) move.candidate.remove()
      if (this.#owns(term, move)) this.#finish(term, move)
    }
  }

  #watchRequest(move: Move): void {
    const cancel = () => {
      move.focus = false
      if (!move.recovery) move.owner.abort()
    }
    // An editor on any desktop can supersede a move between two others.
    for (const id of this.wm.engine.frame.get().outputs.keys()) {
      const output = this.wm.outputs.get(id)
      if (!output) continue
      const doc = output.stage.ownerDocument
      const signal = AbortSignal.any([move.owner.signal, output.lifetime])
      doc.addEventListener('pointerdown', cancel, { capture: true, signal })
      doc.addEventListener('focusin', cancel, { capture: true, signal })
      // During recovery the old field or the empty page can still receive a key.
      // Only a new press or focus change there should override caret restoration.
      if (!move.recovery || output !== move.target)
        doc.addEventListener('keydown', cancel, { capture: true, signal })
    }
  }

  #owns(term: TerminalClient, move: Move): boolean {
    return this.clients.get(term.id) === term && term.move === move
  }

  #finish(term: TerminalClient, move: Move) {
    term.move = undefined
    if (term.placeholder && !move.recovery) this.recover(term)
    this.followShown(term.id)
    this.changed()
  }

  #focus(term: TerminalClient, move: Move): void {
    const { engine } = this.wm
    if (!move.focus || !this.enabled(term.id) || engine.focusedId !== term.id) return
    const doc = term.mount.ownerDocument
    const active = doc.activeElement
    if (
      active &&
      active !== doc.body &&
      !term.mount.contains(active) &&
      !move.target.stage.contains(active)
    )
      return
    term.view?.focus()
    if (
      !move.recovery &&
      term.mount === move.candidate &&
      this.#owns(term, move) &&
      this.enabled(term.id) &&
      engine.focusedId === term.id
    )
      doc.defaultView?.focus()
  }

  #install(term: TerminalClient, move: Move): void {
    const { views, engine } = this.wm
    const { target, source, drop, candidate } = move
    if (!target.current() || !target.stage.contains(candidate)) throw new Error('Lost destination')
    // Either read can discover a missed closure and retire the source synchronously.
    const valid = source.current() && (!drop || drop.valid())
    const returning = Boolean(term.placeholder && target === this.wm.outputs.main)
    const retiringReturn = !returning && this.#retiring.has(term) && target === this.wm.outputs.main
    if (!returning && !retiringReturn && !valid) throw new Error('Stale drop')
    const expected = returning ? term.placeholder : move.original
    if (!expected || term.mount !== expected || !this.#owns(term, move))
      throw new Error('Stale client')
    const cleared = retiringReturn
      ? !views.mountOf(term.id)
      : views.unregisterMount(term.id, expected)
    if (!cleared) throw new Error('Stale registration')
    delete expected.dataset.terminalId
    if (
      !this.#owns(term, move) ||
      !target.current() ||
      term.mount !== expected ||
      views.mountOf(term.id)
    )
      throw new Error('Retired client')
    if (!returning) {
      if (engine.get(term.id)?.output !== source.id) throw new Error('Lost source')
      this.#relocate(term.id, target.id, drop?.corner)
    }
    if (!this.#owns(term, move) || term.mount !== expected) throw new Error('Replaced terminal')
    candidate.dataset.terminalId = term.id
    candidate.classList.remove(STAGING)
    this.#register(term, candidate, target)
    this.#confirm(term, move)
    if (retiringReturn) this.#retiring.delete(term)
  }

  #relocate(id: string, output: string, corner?: OutputDrop['corner']) {
    const commands: WmCommand[] = [{ kind: WmCommandKind.MoveToOutput, windowId: id, output }]
    if (corner)
      commands.push({
        kind: WmCommandKind.Place,
        id,
        to: { kind: DestinationKind.Position, ...corner },
      })
    this.wm.views.runUserCommands(commands)
    this.wm.engine.frame.flush()
  }

  #register(term: TerminalClient, mount: HTMLElement, target: DesktopOutput) {
    const { engine, views } = this.wm
    if (
      !target.current() ||
      this.clients.get(term.id) !== term ||
      engine.get(term.id)?.output !== target.id
    )
      throw new Error('Lost placement')
    views.registerMount(term.id, mount)
    term.mount = mount
    if (!views.refreshMount(term.id, mount)) throw new Error('Could not place terminal')
  }

  #confirm(term: TerminalClient, move: Move) {
    const { target, candidate } = move
    if (
      !target.current() ||
      !this.#owns(term, move) ||
      this.wm.engine.get(term.id)?.output !== target.id ||
      this.wm.views.mountOf(term.id) !== candidate ||
      term.mount !== candidate ||
      !target.stage.contains(candidate)
    ) {
      throw new Error('Terminal placement changed')
    }
  }

  /** Synchronous Phase 1 freeze and registration retirement; returns Phase 2 Main fallback. */
  retire(output: DesktopOutput): () => void {
    const { engine } = this.wm
    const returning: TerminalClient[] = []
    for (const term of this.clients.values()) {
      const move = term.move
      if (move && (move.target === output || move.source === output)) move.owner.abort()
      if (engine.get(term.id)?.output !== output.id) continue
      this.#retireMount(term)
      this.#retiring.add(term)
      returning.push(term)
    }
    return () => {
      const pending = returning.filter((term) => this.#retiring.delete(term))
      let firstError: unknown
      let hasError = false
      const capture = (error: unknown) => {
        if (hasError) return
        hasError = true
        firstError = error
      }
      for (const term of pending) {
        this.#parkSafely(term, capture)
      }
      if (hasError) throw firstError
    }
  }

  #parkSafely(term: TerminalClient, capture: (error: unknown) => void): void {
    try {
      this.#park(term)
    } catch (error) {
      capture(error)
    }
  }

  #retireMount(term: TerminalClient) {
    term.field?.retireDocument()
    term.view?.retireRoute()
    this.wm.views.unregisterMount(term.id, term.mount)
  }

  #park(term: TerminalClient): void {
    const { engine, outputs, views } = this.wm
    if (this.clients.get(term.id) !== term || !outputs.main.current()) return
    if (term.placeholder === term.mount && views.mountOf(term.id) === term.mount)
      return this.recover(term)
    if (views.mountOf(term.id) === term.mount) this.#retireMount(term)
    if (this.clients.get(term.id) !== term || views.mountOf(term.id)) return
    const client = engine.get(term.id)
    if (!client) return
    if (client.output !== MAIN_OUTPUT) this.#relocate(term.id, MAIN_OUTPUT)
    if (this.clients.get(term.id) !== term) return
    const placeholder = outputs.main.stage.ownerDocument.createElement('div')
    placeholder.className = 'wos-terminal-recovery'
    placeholder.textContent = 'Returning terminal…'
    term.placeholder = placeholder
    this.#register(term, placeholder, outputs.main)
    this.#releaseOldCaret(term)
    this.recover(term)
  }

  /** Firefox can replay focusin on the opener's old field as the popup closes.
   * Release only a background terminal's caret, leaving outside editors alone. */
  #releaseOldCaret(term: TerminalClient): void {
    if (this.wm.engine.focusedId !== term.id) return
    const active = term.mount.ownerDocument.activeElement
    if (!active || !('blur' in active) || typeof active.blur !== 'function') return
    for (const other of this.clients.values()) {
      if (other === term || other.placeholder || !other.mount.contains(active)) continue
      if (this.wm.views.mountOf(other.id) === other.mount) active.blur()
      return
    }
  }

  recover(term: TerminalClient): void {
    if (term.move || !term.placeholder || !term.view || this.clients.get(term.id) !== term) return
    const main = this.wm.outputs.main
    void this.#start(term, main, main)
  }

  #retry(term: TerminalClient) {
    const placeholder = term.placeholder
    if (!placeholder || placeholder !== term.mount) return
    const button = placeholder.ownerDocument.createElement('button')
    button.className = 'wos-btn'
    button.type = 'button'
    button.textContent = 'Retry'
    button.onclick = () => {
      if (term.placeholder !== placeholder || !button.isConnected || term.move) return
      placeholder.textContent = 'Returning terminal…'
      this.recover(term)
    }
    placeholder.textContent = 'Could not display this terminal.'
    placeholder.append(button)
  }
}
