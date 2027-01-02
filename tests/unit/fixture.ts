import { HOST_INTERFACE } from '../../scripts/release-pin'
import {
  BootOutcomeKind,
  type BootedSystem,
  type BootedTerminal,
  type BootOptions,
  type BootOutcome,
  type LazyPathMaterializer,
  type LazyPathRegistration,
  type LazyPathSpec,
  type LocalSocketEvent,
  type LocalSocketRequest,
  type OpenTerminalOptions,
  type OwnerLoss,
  type PendingHandler,
  type RootedFilesystem,
  type Runtime,
  type RuntimeAvailability,
  RuntimeAvailabilityState,
  type RuntimeOptions,
  RuntimeStartupStage,
  type RuntimeSupport,
  type SharedFilesystemState,
  type SyncResult,
  VfsError,
  VfsErrorCode,
} from '@waffle-os/runtime'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import {
  PresenceRole,
  type JoinWorkspaceOptions,
  type LeaderRuntime,
  type PresenceState,
  PresenceWait,
  type WorkspacePresence,
} from '@waffle-os/runtime/workspaces'
import type { Image } from '../../src/session/catalog'
import { HOST_SOCKET_NAME } from '../../src/session/host-control'
import { Session } from '../../src/session/session'
import { TEXT_FORMAT } from './fixtures/terminal-display'
import { runtimePage } from './fixtures/runtime-owner'

export const support = { worker: true, sharedArrayBuffer: true, webgpu: false }
export const busy = new VfsError(
  VfsErrorCode.WorkspaceBusy,
  'waffle-vfs-opfs',
  'Workspace is open in another owner',
)

/** What the fixture's site records in `events`. */
export const RELOAD = 'reload page'

const disks = new Set<ReturnType<typeof createTestFilesystem>>()

export async function disposeFixtureDisks(): Promise<void> {
  let failure: { readonly error: unknown } | undefined
  while (disks.size > 0) {
    const pending = Array.from(disks)
    disks.clear()
    const results = await Promise.allSettled(pending.map(async (disk) => (await disk).dispose()))
    const rejected = results.find((result) => result.status === 'rejected')
    if (rejected && !failure) failure = { error: rejected.reason }
  }
  if (failure) throw failure.error
}

export interface MockBootedTerminalHandle {
  readonly terminal: BootedTerminal
  readonly slavePath: string
  readonly generation: number
  readonly writes: Uint8Array[]
  readonly resizes: { readonly cols: number; readonly rows: number }[]
  closed: boolean
  drained: boolean
  pushOutput(bytes: Uint8Array): void
  failOutput(error: Error): void
}

export function createMockBootedTerminal(
  slavePath: string,
  generation: number,
): MockBootedTerminalHandle {
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  const writes: Uint8Array[] = []
  const resizes: { readonly cols: number; readonly rows: number }[] = []
  const handle: MockBootedTerminalHandle = {
    slavePath,
    generation,
    writes,
    resizes,
    closed: false,
    drained: false,
    pushOutput(bytes: Uint8Array) {
      void writer.write(bytes).catch(() => {})
    },
    failOutput(error: Error) {
      void writer.abort(error).catch(() => {})
    },
    terminal: {
      ready: Promise.resolve({ slavePath, generation }),
      output: stream.readable,
      resize(cols: number, rows: number) {
        resizes.push({ cols, rows })
      },
      write(bytes: Uint8Array) {
        writes.push(bytes.slice())
        return bytes.byteLength
      },
      async writable() {},
      close() {
        if (handle.closed) return
        handle.closed = true
        void writer.close().catch(() => {})
      },
      async closeAndDrain() {
        handle.drained = true
        handle.terminal.close()
      },
    },
  }
  return handle
}

export interface MockLocalClient {
  readonly id: number
  readonly closed: Promise<void>
  send(text: string): void
  readLine(): Promise<string | undefined>
  failReceive(errno: number): void
  close(): void
}

export interface MockLocalListenerHub {
  connect(peer: {
    readonly pid: number
    readonly uid?: number
    readonly gid?: number
    readonly generation?: number
  }): MockLocalClient
}

type RxQueueItem =
  | { readonly kind: 'data'; readonly data: Uint8Array }
  | { readonly kind: 'eof' }
  | { readonly kind: 'error'; readonly errno: number }

interface MockClientState {
  readonly id: number
  readonly rxQueue: RxQueueItem[]
  readonly closedDeferred: ReturnType<typeof Promise.withResolvers<void>>
  rxWaiter?: (reply: { readonly data: Uint8Array; readonly errno: number }) => void
  readonly txQueue: string[]
  txWaiter?: (line: string | undefined) => void
  txBuf: string
  peerClosed: boolean
  serverClosed: boolean
}

export function createMockLocalListener(): {
  readonly port: MessagePort
  readonly hub: MockLocalListenerHub
  close(): void
} {
  const channel = new MessageChannel()
  const port = channel.port1
  const clients = new Map<number, MockClientState>()
  let nextClientId = 1

  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  const deliverTx = (client: MockClientState, bytes: Uint8Array) => {
    client.txBuf += decoder.decode(bytes, { stream: true })
    for (;;) {
      const nl = client.txBuf.indexOf('\n')
      if (nl < 0) break
      const line = client.txBuf.slice(0, nl)
      client.txBuf = client.txBuf.slice(nl + 1)
      if (client.txWaiter) {
        const wake = client.txWaiter
        client.txWaiter = undefined
        wake(line)
      } else {
        client.txQueue.push(line)
      }
    }
  }

  const toReceiveReply = (item: RxQueueItem) => ({
    data: item.kind === 'data' ? item.data : new Uint8Array(0),
    errno: item.kind === 'error' ? item.errno : 0,
  })

  const pushRx = (client: MockClientState, item: RxQueueItem) => {
    if (client.serverClosed) return
    if (client.rxWaiter) {
      const wake = client.rxWaiter
      client.rxWaiter = undefined
      wake(toReceiveReply(item))
      return
    }
    client.rxQueue.push(item)
  }

  const finishClient = (client: MockClientState) => {
    if (client.serverClosed) return
    client.serverClosed = true
    client.peerClosed = true
    if (client.rxWaiter) {
      const wake = client.rxWaiter
      client.rxWaiter = undefined
      wake({ data: new Uint8Array(0), errno: 0 })
    }
    if (client.txWaiter) {
      const wake = client.txWaiter
      client.txWaiter = undefined
      wake(undefined)
    }
    clients.delete(client.id)
    client.closedDeferred.resolve()
  }

  port.onmessage = (event: MessageEvent<LocalSocketRequest>) => {
    const req = event.data
    if (!('client' in req)) {
      port.postMessage({ op: 'reply', id: req.id, errno: 0 } satisfies LocalSocketEvent)
      return
    }
    const client = clients.get(req.client)
    if (!client) {
      port.postMessage({ op: 'reply', id: req.id, errno: 9 } satisfies LocalSocketEvent)
      return
    }
    if (req.op === 'close') {
      finishClient(client)
      port.postMessage({ op: 'reply', id: req.id, errno: 0 } satisfies LocalSocketEvent)
      return
    }
    if (req.op === 'send') {
      deliverTx(client, req.data)
      port.postMessage({
        op: 'reply',
        id: req.id,
        errno: 0,
        count: req.data.byteLength,
      } satisfies LocalSocketEvent)
      return
    }
    if (req.op === 'receive') {
      if (client.rxQueue.length > 0) {
        const { data, errno } = toReceiveReply(client.rxQueue.shift()!)
        port.postMessage({ op: 'reply', id: req.id, errno, data } satisfies LocalSocketEvent)
        return
      }
      if (client.peerClosed) {
        port.postMessage({
          op: 'reply',
          id: req.id,
          errno: 0,
          data: new Uint8Array(0),
        } satisfies LocalSocketEvent)
        return
      }
      client.rxWaiter = ({ data, errno }) => {
        port.postMessage({ op: 'reply', id: req.id, errno, data } satisfies LocalSocketEvent)
      }
    }
  }
  port.start()

  const hub: MockLocalListenerHub = {
    connect(peer) {
      const id = nextClientId++
      const state: MockClientState = {
        id,
        rxQueue: [],
        closedDeferred: Promise.withResolvers<void>(),
        txQueue: [],
        txBuf: '',
        peerClosed: false,
        serverClosed: false,
      }
      clients.set(id, state)
      port.postMessage({
        op: 'accepted',
        client: id,
        credentials: { pid: peer.pid, uid: peer.uid ?? 1000, gid: peer.gid ?? 1000 },
        ...(peer.generation !== undefined ? { generation: peer.generation } : {}),
      } satisfies LocalSocketEvent)
      return {
        id,
        closed: state.closedDeferred.promise,
        send(text: string) {
          if (state.peerClosed || state.serverClosed) return
          pushRx(state, { kind: 'data', data: encoder.encode(text) })
        },
        readLine() {
          if (state.txQueue.length > 0) return Promise.resolve(state.txQueue.shift()!)
          if (state.serverClosed) return Promise.resolve(undefined)
          return new Promise<string | undefined>((resolve) => {
            state.txWaiter = resolve
          })
        },
        failReceive(errno: number) {
          if (state.peerClosed || state.serverClosed) return
          state.peerClosed = true
          pushRx(state, { kind: 'error', errno })
        },
        close() {
          if (state.peerClosed || state.serverClosed) return
          state.peerClosed = true
          pushRx(state, { kind: 'eof' })
        },
      }
    },
  }

  return {
    port: channel.port2,
    hub,
    close() {
      for (const client of Array.from(clients.values())) finishClient(client)
      port.close()
      channel.port2.close()
    },
  }
}

export interface MockBootHandle {
  readonly executable: string
  readonly options?: BootOptions
  readonly consoleHandle: MockBootedTerminalHandle
  readonly extraHandles: MockBootedTerminalHandle[]
  readonly system: BootedSystem
  resolveOutcome(outcome: BootOutcome): void
  rejectOutcome(error: unknown): void
}

const LEFT = 'left the presence'
const FOLLOWED = 'another page leads'

/**
 * A presence the test drives. By default nobody else leads, so it starts this page's runtime a
 * turn after joining; `follow`, `leaderGone` and `supersede` stand in for other pages.
 */
export class FakePresence implements WorkspacePresence {
  onChange: ((state: PresenceState) => void) | undefined
  lease: WorkspacePresence['lease']
  view: WorkspacePresence['view']
  state: PresenceState = { role: PresenceRole.Joining }
  starts = 0
  leaves = 0
  private starting?: Promise<void>
  private attempt?: AbortController
  runtime?: LeaderRuntime

  private readonly leaving = Promise.withResolvers<void>()
  private leaveGate?: Promise<void>
  /** `leave()` finished: presence's locks and channel are gone. */
  left = false

  constructor(
    readonly workspace: string,
    private readonly options: JoinWorkspaceOptions,
    private readonly control: PresenceControl,
  ) {
    if (control.autoStart) queueMicrotask(() => this.start())
  }

  /** Resolves once the page asked to leave. */
  get leaveCalled(): Promise<void> {
    return this.leaving.promise
  }

  /**
   * As the runtime's presence: `Ended` is reported at once, but leaving finishes only when the
   * returned release runs.
   */
  holdLeave(): () => void {
    const gate = Promise.withResolvers<void>()
    this.leaveGate = gate.promise
    return () => gate.resolve()
  }

  /** A kernel wait before launch. Leaving cancels it and joins the start chain. */
  waitForRetirement(read: () => RuntimeAvailability): AbortSignal {
    const owner = read()
    if (owner.state !== RuntimeAvailabilityState.Held) throw new Error('Expected a held page')
    const attempt = new AbortController()
    this.attempt = attempt
    this.set({ role: PresenceRole.Starting, wait: PresenceWait.Retirement })
    this.starting = owner.changed(attempt.signal).then(
      () => {
        if (!attempt.signal.aborted && read().state === RuntimeAvailabilityState.Free) this.start()
      },
      () => {},
    )
    return attempt.signal
  }

  start(): void {
    if (this.state.role === PresenceRole.Ended) return
    const attempt = new AbortController()
    this.attempt = attempt
    this.starts++
    this.set({ role: PresenceRole.Starting })
    this.starting = this.options.start({ signal: attempt.signal, onStartupStage: () => {} }).then(
      (runtime) => {
        if (attempt.signal.aborted) return
        this.runtime = runtime
        this.set({ role: PresenceRole.Leader })
      },
      (error: unknown) => {
        if (attempt.signal.aborted) return
        // The page hid mid-start: presence joins again instead of ending.
        if (this.control.abandonStarts > 0) {
          this.control.abandonStarts--
          this.rejoin(this.control.autoStart)
          return
        }
        this.end(error as Error)
      },
    )
  }

  set(state: PresenceState): void {
    this.state = state
    this.onChange?.(state)
  }

  /** Another page answered: abort any start and follow it. */
  follow(wait?: PresenceWait): void {
    this.attempt?.abort(new Error(FOLLOWED))
    this.set(wait ? { role: PresenceRole.Follower, wait } : { role: PresenceRole.Follower })
  }

  /** The leader went, or this page's runtime was superseded: join again and start. */
  rejoin(autoStart = true): void {
    this.runtime = undefined
    this.set({ role: PresenceRole.Joining })
    if (autoStart) queueMicrotask(() => this.start())
  }

  end(error?: Error): void {
    if (this.state.role === PresenceRole.Ended) return
    this.attempt?.abort(new Error(LEFT))
    this.set(error ? { role: PresenceRole.Ended, error } : { role: PresenceRole.Ended })
  }

  async leave(): Promise<void> {
    this.leaves++
    this.end()
    this.leaving.resolve()
    await this.starting
    await this.leaveGate
    this.left = true
  }
}

export interface PresenceControl {
  autoStart: boolean
  /** How many of the next failed starts presence abandons and starts again. */
  abandonStarts: number
}

function createMockDisplaySurface(id: number) {
  return {
    id,
    async presentShm() {},
    async rebindSink(_canvas: HTMLCanvasElement) {
      return { republished: false, retainedLost: false }
    },
    unmap() {},
    dispose() {},
  }
}

export function fixture(
  image: Image = {
    units: [],
    id: '0'.repeat(64),
    host: HOST_INTERFACE,
    release: 'test',
    urls: {},
    payloads: {},
  },
  prepareImage?: ConstructorParameters<typeof Session>[1],
) {
  const disk = createTestFilesystem({ storage: 'disk' })
  disks.add(disk)
  const events: string[] = []
  const options: RuntimeOptions[] = []
  const boots: MockBootHandle[] = []
  const pendingCalls: { handler: PendingHandler; disposed: boolean }[] = []
  const lazyCalls: {
    readonly spec: LazyPathSpec
    readonly materialize: LazyPathMaterializer
    readonly marked: Partial<LazyPathSpec>[]
    disposed: boolean
  }[] = []
  let hostHub: MockLocalListenerHub | undefined
  const hostHubs: MockLocalListenerHub[] = []
  const listeners: { name: string; closes: number }[] = []
  let nextPts = 1
  let nextGen = 1
  const presences: FakePresence[] = []
  const presenceControl: PresenceControl = { autoStart: true, abandonStarts: 0 }

  const root = {
    async unlink(path: string, { recursive }: { recursive: boolean }) {
      events.push(`unlink ${path} ${recursive}`)
      return true
    },
    async sync() {
      events.push('sync')
      return { kind: 'durable' }
    },
    async close() {
      events.push('root closed')
    },
  }
  const fs = {
    vfs: { storage: 'opfs' },
    ownershipLost: false,
    onOwnershipLost: undefined as ((loss: OwnerLoss) => void) | undefined,
    state: { status: 'ready', parked: false } as SharedFilesystemState,
    async ready() {
      if (!fs.onOwnershipLost) throw new Error('Missing loss handler')
      events.push('ready')
    },
    async stat(path: string): Promise<{ kind: string } | undefined> {
      const handle = await (await disk).root('/', { symlinks: 'reject' })
      try {
        const rel = path.replace(/^\/+/, '')
        if (!rel) return { kind: 'dir' }
        const info = await handle.stat(rel, { follow: false })
        return { kind: info.kind === 'directory' ? 'dir' : info.kind }
      } catch {
        return undefined
      } finally {
        await handle.close()
      }
    },
    async mkdirp(path: string) {
      events.push(`mkdir ${path}`)
      const handle = await (await disk).root('/')
      try {
        await handle.mkdir(path.slice(1), { recursive: true })
      } finally {
        await handle.close()
      }
    },
    async root(path: string, { symlinks }: { symlinks: string }) {
      const handle = await (await disk).root(path, { symlinks: symlinks as 'reject' })
      const unlink = handle.unlink.bind(handle)
      const sync = handle.sync.bind(handle)
      const close = handle.close.bind(handle)
      let reset = false
      handle.unlink = async (name, opts) => {
        if (name === 'home/user') {
          reset = true
          events.push('root / reject')
          await root.unlink(name, { recursive: Boolean(opts?.recursive) })
        }
        return unlink(name, opts)
      }
      handle.sync = async () => {
        if (reset && (await root.sync()).kind !== 'durable') throw new Error('volatile')
        return sync()
      }
      handle.close = async () => {
        if (reset) await root.close()
        return close()
      }
      return handle as RootedFilesystem
    },
    servePending(handler: PendingHandler) {
      const entry = { handler, disposed: false }
      pendingCalls.push(entry)
      return {
        dispose() {
          entry.disposed = true
        },
      }
    },
    registerLazyPaths(spec: LazyPathSpec, materialize: LazyPathMaterializer): LazyPathRegistration {
      const entry = { spec, materialize, marked: [] as Partial<LazyPathSpec>[], disposed: false }
      lazyCalls.push(entry)
      return {
        markMaterialized(part) {
          entry.marked.push(part)
        },
        dispose() {
          entry.disposed = true
        },
      }
    },
    async sync(): Promise<readonly SyncResult[]> {
      events.push('flush')
      return (await disk).sync()
    },
    async chmod(_path: string, _mode: number) {},
    async writeFile(_path: string, _data: Uint8Array | string, _opts?: { mode?: number }) {},
    async directoryHandle(_path: string) {
      return {
        handle: 1,
        release() {},
      }
    },
    async createReadRectsPort() {
      const channel = new MessageChannel()
      channel.port1.close()
      return channel.port2
    },
  }
  const runtime = {
    filesystem: fs,
    async boot(executable: string, bootOptions?: BootOptions): Promise<BootedSystem> {
      events.push(`boot ${executable}`)
      const consoleHandle = createMockBootedTerminal('/dev/pts/0', nextGen++)
      const extraHandles: MockBootedTerminalHandle[] = []
      const outcomeDeferred = Promise.withResolvers<BootOutcome>()
      let settled = false
      const resolveOutcome = (outcome: BootOutcome) => {
        if (settled) return
        settled = true
        outcomeDeferred.resolve(outcome)
      }
      const rejectOutcome = (error: unknown) => {
        if (settled) return
        settled = true
        outcomeDeferred.reject(error)
      }
      const system: BootedSystem = {
        console: consoleHandle.terminal,
        initImageGeneration: 1,
        openTerminal(_termOpts?: OpenTerminalOptions) {
          const path = `/dev/pts/${nextPts++}`
          const extra = createMockBootedTerminal(path, nextGen++)
          extraHandles.push(extra)
          return extra.terminal
        },
        result: outcomeDeferred.promise,
        async forceStop() {
          events.push('forceStop')
          const outcome: BootOutcome = { kind: BootOutcomeKind.STOPPED }
          resolveOutcome(outcome)
          return outcome
        },
      }
      boots.push({
        executable,
        options: bootOptions,
        consoleHandle,
        extraHandles,
        system,
        resolveOutcome,
        rejectOutcome,
      })
      return system
    },
    async network() {
      return {
        async listenLocal(opts: { directory: number; name: string }) {
          const mock = createMockLocalListener()
          const listener = { name: opts.name, closes: 0 }
          listeners.push(listener)
          if (opts.name === HOST_SOCKET_NAME) {
            hostHub = mock.hub
            hostHubs.push(mock.hub)
          }
          return {
            port: mock.port,
            async createMemfd(_bytes: Uint8Array, _options?: { readonly name?: string }) {
              return 'mock-keymap-handle'
            },
            async close() {
              listener.closes++
              mock.close()
            },
          }
        },
      }
    },
    async display() {
      let nextId = 1
      return {
        createGraphicsSession() {
          return { revoke() {} }
        },
        createSurface() {
          return createMockDisplaySurface(nextId++)
        },
        async stageRevision(group: number, revision: number) {
          return { group, revision, latchedRevision: revision, applied: true }
        },
      }
    },
    async dispose() {
      events.push('dispose')
    },
  }
  const page = runtimePage(runtime as unknown as Runtime)
  const platform: ConstructorParameters<typeof Session>[0] = {
    image,
    terminalFormat: TEXT_FORMAT,
    runtimeAvailability: page.read,
    createRuntime(config) {
      const claimed = page.create()
      options.push(config)
      // Each runtime has a filesystem of its own: a loss or a park does not outlive it.
      fs.ownershipLost = false
      fs.state = { status: 'ready', parked: false }
      // The real runtime reports `opening` before createRuntime returns.
      config.onStartupStage?.(RuntimeStartupStage.Opening)
      return claimed
    },
    async probeRuntimeSupport(): Promise<RuntimeSupport> {
      return support
    },
    async eraseCorrupt(name) {
      events.push(`erase ${name}`)
    },
    joinWorkspace(workspace, options) {
      const presence = new FakePresence(workspace, options, presenceControl)
      presences.push(presence)
      return presence
    },
    site: {
      async acquire() {
        return () => {}
      },
      // As a page that is on its way out: nothing settles any more.
      reload() {
        events.push(RELOAD)
        return new Promise<never>(() => {})
      },
    },
  }
  const session = new Session(platform, prepareImage)
  return {
    disk,
    session,
    platform,
    factory: page.factory,
    first: page.first,
    claim: page.claim,
    runtime,
    options,
    fs,
    root,
    events,
    boots,
    lazyCalls,
    pendingCalls,
    get hostHub() {
      return hostHub
    },
    hostHubs,
    listeners,
    presences,
    presenceControl,
  }
}

/** Open with a presence that waits for the test to say who leads. */
export async function joining(harness: ReturnType<typeof fixture>) {
  harness.presenceControl.autoStart = false
  const opened = harness.session.open()
  // The session joins on its next turn.
  for (let turn = 0; turn < 10 && !harness.presences.length; turn++) await Promise.resolve()
  const presence = harness.presences.at(-1)!
  return { opened, presence }
}

/** End the open session's guest and hold the flush its close makes; the result lets it finish. */
export async function exitGuestHoldingFlush({ fs, boots }: ReturnType<typeof fixture>) {
  const flushing = Promise.withResolvers<void>()
  const flushed = Promise.withResolvers<void>()
  const sync = fs.sync
  fs.sync = async () => {
    flushing.resolve()
    await flushed.promise
    return sync()
  }
  boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  await flushing.promise
  return () => flushed.resolve()
}
