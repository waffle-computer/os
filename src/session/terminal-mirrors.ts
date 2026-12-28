import {
  Errno,
  PresenceRole,
  VfsErrnoError,
  type JsonValue,
  type RemoteTerminal,
  type RuntimeView,
} from '@waffle-os/runtime/workspaces'
import type { PresenceMembership } from './presence-membership'
import type { ManagedTerminalPort } from './terminals/local-terminals'
import type { ShellSignal } from './shell-startup'
import type { MirrorDisplay, TerminalGeometry } from './terminal-display'
import { TerminalIo } from './terminal-io'

export interface MirrorSet {
  readonly console?: ShellSignal
  readonly extras: readonly MirroredTerminalOffer[]
}

/** One attachment, even when the leader reuses a title or a share ID. */
export interface MirroredTerminalOffer {
  readonly id: string
  readonly title: string
  /** Consumed once. A withdrawn offer cannot open a later copy. */
  open(
    geometry: TerminalGeometry,
    display: MirrorDisplay,
    changed: () => void,
  ): Pick<ManagedTerminalPort, 'io' | 'close'> | null
  close(): void
}

interface Source {
  readonly membership: PresenceMembership
  readonly view: RuntimeView
  readonly leader?: string
  readonly changed: () => void
  readonly dismissed: Set<string>
}

interface Binding {
  readonly remote: RemoteTerminal
  readonly source: Source
  offer?: MirroredTerminalOffer
  console?: { readonly display: MirrorDisplay; readonly signal: ShellSignal }
  io?: TerminalIo
  draining?: boolean
  closing?: Promise<void>
}

function shareId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0
}

function metadata(value: JsonValue | undefined) {
  if (!value || typeof value !== 'object' || !('console' in value) || !('extras' in value)) return
  const { console, extras } = value
  if (console !== null && !shareId(console)) return
  if (!Array.isArray(extras)) return
  const ids = new Set<string>()
  if (console !== null) ids.add(console)
  for (const id of extras) {
    if (!shareId(id) || ids.has(id)) return
    ids.add(id)
  }
  return { console, ids }
}

/** Only simultaneous metadata and a writable grant can identify a terminal. */
function targets({ membership, view, leader, dismissed }: Source, windowed: boolean) {
  const { role, wait, leaderId } = membership.state
  if (membership.ended || membership.signal.aborted || membership.view !== view) return
  if (role !== PresenceRole.Follower || wait || leaderId !== leader) return
  const published = metadata(view.state)
  if (!published) return
  for (const id of dismissed) {
    if (!published.ids.has(id)) dismissed.delete(id)
  }
  const grants = new Map<string, RemoteTerminal>()
  for (const remote of view.terminals) {
    if (grants.has(remote.id)) return
    grants.set(remote.id, remote)
  }
  const wanted = new Map<RemoteTerminal, boolean>()
  for (const id of published.ids) {
    const remote = grants.get(id)
    if (remote && !remote.readOnly) wanted.set(remote, !windowed && id === published.console)
  }
  return { wanted, grants, console: windowed ? null : published.console }
}

/** Owns only the local ends of a follower's grants. Presence owns the view itself. */
export class TerminalMirrors {
  private source?: Source
  private revision = 0
  private readonly live = new Map<RemoteTerminal, Binding>()
  private readonly retired = new WeakSet<RemoteTerminal>()
  private readonly drains = new Set<Promise<void>>()
  snapshot?: MirrorSet
  /** A reused console must reset its parser after the final mirror write. */
  private mirrored = false

  get needsReset(): boolean {
    return this.mirrored
  }

  consoleReset(): void {
    this.mirrored = false
  }

  constructor(
    private readonly primary: TerminalIo,
    private readonly changed: () => void,
    private readonly failed: (error: unknown) => void,
    /** Desktop mode offers the console's shell like any other, for a window. */
    private readonly windowed: () => boolean = () => false,
  ) {}

  follow(membership?: PresenceMembership): void {
    const prior = this.source
    const view = membership?.view
    const leader = membership?.state.leaderId
    if (
      prior &&
      prior.membership === membership &&
      prior.view === view &&
      prior.leader === leader
    ) {
      this.refresh()
      return
    }
    if (prior) {
      this.source = undefined
      if (prior.view.onStateChange === prior.changed) prior.view.onStateChange = undefined
      if (prior.view.onTerminalsChange === prior.changed) prior.view.onTerminalsChange = undefined
    }
    if (membership && view) {
      const changed = () => {
        if (this.source?.changed === changed) this.refresh()
      }
      this.source = { membership, view, leader, changed, dismissed: new Set() }
      view.onStateChange = changed
      view.onTerminalsChange = changed
    }
    this.refresh()
  }

  refresh(): void {
    // Aborting a parser can synchronously replace grants and publish a newer snapshot.
    const revision = ++this.revision
    const source = this.source
    const next = source && targets(source, this.windowed())
    for (const binding of this.live.values()) {
      if (!this.retain(binding, next)) void this.retire(binding)
      if (revision !== this.revision) return
    }
    let console: ShellSignal | undefined
    const extras: MirroredTerminalOffer[] = []
    for (const [remote, primary] of next?.wanted ?? []) {
      if (!source || this.retired.has(remote)) continue
      const binding = this.live.get(remote) ?? { remote, source }
      if (source.dismissed.has(remote.id)) {
        void this.retire(binding)
        if (revision !== this.revision) return
        continue
      }
      if (primary) console = this.attachConsole(binding)
      else extras.push(this.offer(binding))
      if (revision !== this.revision) return
    }
    const prior = this.snapshot
    if (
      prior?.console === console &&
      (prior?.extras.length ?? 0) === extras.length &&
      extras.every((item, i) => prior?.extras[i] === item)
    )
      return
    this.snapshot = console || extras.length ? { console, extras } : undefined
    this.changed()
  }

  /** A removed grant can still have a final answer. Keep its mount until the reader settles. */
  private retain(binding: Binding, next: ReturnType<typeof targets>): boolean {
    const { remote, source, io } = binding
    if (!next || source !== this.source) return false
    if (binding.console && binding.console.display !== this.primary.output) return false
    const primary = Boolean(binding.console)
    if (!binding.draining && next.wanted.get(remote) === primary) return true
    // A replacement or explicit presentation change can overtake an unfinished read.
    if (!io || next.grants.has(remote.id)) return false
    if (primary && next.console && next.console !== remote.id) return false
    next.wanted.set(remote, primary)
    if (!binding.draining) {
      binding.draining = true
      void io.drainMirror()
    }
    return true
  }

  private attachConsole(binding: Binding): ShellSignal | undefined {
    if (binding.console) return binding.console.signal
    const display = this.primary.output
    if (this.drains.size || !display || !('frame' in display)) return
    this.mirrored = true
    const signal = this.attach(binding, this.primary, display, this.changed)
    binding.console = { display, signal }
    return signal
  }

  private offer(binding: Binding): MirroredTerminalOffer {
    if (binding.offer) return binding.offer
    const { remote } = binding
    this.live.set(remote, binding)
    const close = () => this.dismiss(binding)
    binding.offer = {
      id: remote.id,
      title: remote.title,
      open: (geometry, display, changed) => {
        if (this.live.get(remote) !== binding || binding.io) return null
        const io = new TerminalIo(geometry)
        this.attach(binding, io, display, changed)
        return { io, close }
      },
      close: () => void close(),
    }
    return binding.offer
  }

  private attach(
    binding: Binding,
    io: TerminalIo,
    display: MirrorDisplay,
    changed: () => void,
  ): ShellSignal {
    this.live.set(binding.remote, binding)
    binding.io = io
    io.onEnd = () => this.ended(binding)
    io.onError = (error) => this.ended(binding, { error })
    return io.attachMirror(
      binding.remote,
      display,
      binding.source.membership.terminalFormat,
      () => {
        if (this.live.get(binding.remote) === binding) changed()
      },
    )
  }

  private ended(binding: Binding, failure?: { error: unknown }): void {
    if (this.live.get(binding.remote) !== binding) return
    void this.retire(binding)
    this.refresh()
    if (!failure) return
    const { error } = failure
    if (
      binding.draining &&
      error instanceof VfsErrnoError &&
      (error.errno === Errno.EACCES || error.errno === Errno.EPIPE)
    )
      return
    this.failed(error)
  }

  private dismiss(binding: Binding): Promise<void> {
    const { remote } = binding
    if (this.live.get(remote) !== binding) return binding.closing ?? Promise.resolve()
    this.source?.dismissed.add(remote.id)
    const closing = this.retire(binding)
    this.refresh()
    return closing
  }

  /** Invalidate every handle synchronously. close() may in turn report a new list. */
  private retire(binding: Binding): Promise<void> {
    const { remote, io } = binding
    this.live.delete(remote)
    this.retired.add(remote)
    if (io) {
      io.onEnd = undefined
      io.onError = undefined
    }
    // A parser's abort listener can announce a replacement synchronously. Reserve
    // the drain first so that replacement cannot attach to a retiring primary.
    const closing = Promise.withResolvers<void>()
    const drain = closing.promise.catch(this.failed).finally(() => {
      this.drains.delete(drain)
      if (!this.drains.size && this.source) this.refresh()
    })
    binding.closing = drain
    this.drains.add(drain)
    closing.resolve(io ? io.closeImmediate() : Promise.resolve().then(() => remote.close()))
    return drain
  }

  get draining(): boolean {
    return this.drains.size > 0
  }

  /** Following has ended. A local boot or reload joins every last display write. */
  async drain(): Promise<void> {
    while (this.drains.size) await Promise.all(this.drains)
  }
}
