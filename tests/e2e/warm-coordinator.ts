import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

export const LOCK_PORT_ENV = 'WAFFLE_E2E_LOCK_PORT'
export const RM_OPTIONS = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 } as const

const HOST = '127.0.0.1'
const READY_SUFFIX = '.ready'
const STAGE_PREFIX = 'st-'
const CHILD_STOP_GRACE_MS = 10_000
const CHILD_KILL_TIMEOUT_MS = 5_000
const CHILD_POLL_MS = 25
const DEFAULT_CONTROL_TIMEOUT_MS = 10_000

const Platform = {
  Linux: 'linux',
  Win32: 'win32',
} as const

const Command = {
  Acquire: 'acquire',
  Complete: 'complete',
  Fail: 'fail',
  RegisterChild: 'register-child',
  UnregisterChild: 'unregister-child',
} as const

const Reply = {
  Build: 'build',
  Ready: 'ready',
  Failed: 'failed',
  Ok: 'ok',
} as const

interface RequestMessage {
  readonly type: (typeof Command)[keyof typeof Command]
  readonly key: string
  readonly error?: string
  readonly pid?: number
  readonly scratchDir?: string
}

interface ReplyMessage {
  readonly type: (typeof Reply)[keyof typeof Reply]
  readonly error?: string
}

type BuildOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string }

interface Entry {
  done?: BuildOutcome
  owner?: Socket
  readonly waiters: Socket[]
}

interface ManagedChild {
  readonly pid: number
  readonly scratchDir: string
}

export interface Coordinator {
  readonly port: number
  waiterCount(key: string): number
  close(): Promise<void>
}

export interface RunOnceOptions {
  readonly port?: number
  readonly beforeNotify?: () => Promise<void>
}

function sendLine(socket: Socket, message: ReplyMessage | RequestMessage): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`)
}

function notifyWaiters(waiters: Socket[], message: ReplyMessage): void {
  while (waiters.length > 0) {
    const waiter = waiters.shift()!
    sendLine(waiter, message)
    waiter.end()
  }
}

function promoteNextWaiter(entry: Entry): void {
  while (entry.waiters.length > 0) {
    const next = entry.waiters.shift()!
    if (next.destroyed) continue
    entry.owner = next
    sendLine(next, { type: Reply.Build })
    return
  }
}

function isLinuxZombie(pid: number): boolean {
  if (process.platform !== Platform.Linux) return false
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const afterComm = stat.lastIndexOf(')')
    return afterComm >= 0 && stat[afterComm + 2] === 'Z'
  } catch {
    return false
  }
}

function signalProcess(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, signal)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (!signalProcess(pid, 0)) return false
  return !isLinuxZombie(pid)
}

function isGroupAlive(pgid: number): boolean {
  if (process.platform === Platform.Win32) return isPidAlive(pgid)
  return signalProcess(-pgid, 0)
}

export async function findPidsMatchingText(needle: string): Promise<number[]> {
  if (process.platform === Platform.Win32) return []
  try {
    const { stdout } = await runFile('ps', ['-eo', 'pid=,args='])
    const pids: number[] = []
    for (const line of stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      if (!match) continue
      const pid = Number.parseInt(match[1]!, 10)
      if (pid !== process.pid && match[2]!.includes(needle)) pids.push(pid)
    }
    return pids
  } catch {
    return []
  }
}

async function isManagedChildActive(child: ManagedChild): Promise<boolean> {
  if (isPidAlive(child.pid) || isGroupAlive(child.pid)) return true
  const lingering = await findPidsMatchingText(child.scratchDir)
  return lingering.length > 0
}

async function waitUntilStopped(child: ManagedChild, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await isManagedChildActive(child))) return true
    await sleep(CHILD_POLL_MS)
  }
  return !(await isManagedChildActive(child))
}

async function stopManagedChild(child: ManagedChild): Promise<void> {
  if (!(await isManagedChildActive(child))) return
  if (isPidAlive(child.pid)) signalProcess(child.pid, 'SIGINT')
  if (await waitUntilStopped(child, CHILD_STOP_GRACE_MS)) return

  if (process.platform !== Platform.Win32) signalProcess(-child.pid, 'SIGKILL')
  signalProcess(child.pid, 'SIGKILL')
  for (const pid of await findPidsMatchingText(child.scratchDir)) {
    signalProcess(pid, 'SIGKILL')
  }
  await waitUntilStopped(child, CHILD_KILL_TIMEOUT_MS)
}

function handleAcquire(entry: Entry, socket: Socket): void {
  if (entry.done?.ok) {
    sendLine(socket, { type: Reply.Ready })
    socket.end()
    return
  }
  if (entry.done) {
    sendLine(socket, { type: Reply.Failed, error: entry.done.error })
    socket.end()
    return
  }
  if (!entry.owner) {
    entry.owner = socket
    sendLine(socket, { type: Reply.Build })
    return
  }
  entry.waiters.push(socket)
}

function handleMessage(
  entries: Map<string, Entry>,
  children: Map<number, ManagedChild>,
  socket: Socket,
  raw: string,
): void {
  const message = JSON.parse(raw) as RequestMessage
  if (message.type === Command.RegisterChild) {
    if (message.pid && message.scratchDir) {
      children.set(message.pid, { pid: message.pid, scratchDir: message.scratchDir })
    }
    sendLine(socket, { type: Reply.Ok })
    return
  }
  if (message.type === Command.UnregisterChild) {
    if (message.pid) children.delete(message.pid)
    sendLine(socket, { type: Reply.Ok })
    return
  }

  const entry = entries.get(message.key) ?? { waiters: [] }
  entries.set(message.key, entry)
  if (message.type === Command.Acquire) {
    handleAcquire(entry, socket)
    return
  }

  if (entry.owner !== socket) {
    sendLine(socket, { type: Reply.Ok })
    return
  }

  entry.owner = undefined
  if (message.type === Command.Complete) {
    entry.done = { ok: true }
    sendLine(socket, { type: Reply.Ok })
    notifyWaiters(entry.waiters, { type: Reply.Ready })
    return
  }

  const error = message.error ?? 'Unknown build failure'
  entry.done = { ok: false, error }
  sendLine(socket, { type: Reply.Ok })
  notifyWaiters(entry.waiters, { type: Reply.Failed, error })
}

function releaseSocket(entries: Map<string, Entry>, socket: Socket): void {
  for (const entry of entries.values()) {
    const waiterIndex = entry.waiters.indexOf(socket)
    if (waiterIndex >= 0) entry.waiters.splice(waiterIndex, 1)
    if (entry.owner !== socket) continue
    entry.owner = undefined
    promoteNextWaiter(entry)
  }
}

/**
 * Starts a local TCP coordinator owned by the test runner process. Because the OS closes a
 * worker's socket immediately on crash or SIGKILL, a lost builder releases its lease right away,
 * and registered nested test runners are stopped and awaited before global teardown deletes the
 * run root.
 */
export async function startCoordinator(): Promise<Coordinator> {
  const entries = new Map<string, Entry>()
  const children = new Map<number, ManagedChild>()
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.length > 0) handleMessage(entries, children, socket, line)
      }
    })
    socket.on('error', () => {
      // Closed/reset sockets are cleaned up by the close listener below.
    })
    socket.on('close', () => {
      sockets.delete(socket)
      releaseSocket(entries, socket)
    })
  })
  server.unref()

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, HOST, () => resolve())
  })
  const { port } = server.address() as AddressInfo

  return {
    port,
    waiterCount: (key: string) => entries.get(key)?.waiters.length ?? 0,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      const activeChildren = Array.from(children.values())
      children.clear()
      await Promise.all(activeChildren.map((child) => stopManagedChild(child)))
    },
  }
}

export function isReadyMarkerPresent(targetDir: string): boolean {
  return existsSync(`${targetDir}${READY_SUFFIX}`)
}

function readReadyMarker(donePath: string): string | undefined {
  if (!existsSync(donePath)) return undefined
  return readFileSync(donePath, 'utf8')
}

function writeReadyMarkerAtomically(donePath: string, content: string): void {
  const tempPath = `${donePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tempPath, content)
  renameSync(tempPath, donePath)
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const port = Number.parseInt(raw, 10)
  return Number.isInteger(port) && port > 0 ? port : undefined
}

class LeaseClient {
  readonly #socket: Socket
  readonly #lines: string[] = []
  #pending?: {
    readonly resolve: (line: string) => void
    readonly reject: (error: Error) => void
  }
  #buffer = ''
  #closedError?: Error

  private constructor(socket: Socket) {
    this.#socket = socket
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => this.#onData(chunk))
    socket.on('error', (error) => this.#fail(error))
    socket.on('close', () => this.#fail(new Error('Coordinator closed the lock connection')))
  }

  static connect(port: number, timeoutMs: number): Promise<LeaseClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: HOST, port })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error(`Timed out after ${timeoutMs} ms connecting to coordinator on ${port}`))
      }, timeoutMs)
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve(new LeaseClient(socket))
      })
    })
  }

  #onData(chunk: string): void {
    this.#buffer += chunk
    const lines = this.#buffer.split('\n')
    this.#buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.length === 0) continue
      if (this.#pending) {
        const pending = this.#pending
        this.#pending = undefined
        pending.resolve(line)
        continue
      }
      this.#lines.push(line)
    }
  }

  #fail(error: Error): void {
    if (this.#closedError) return
    this.#closedError = error
    if (!this.#pending) return
    const pending = this.#pending
    this.#pending = undefined
    pending.reject(error)
  }

  send(message: RequestMessage): void {
    sendLine(this.#socket, message)
  }

  nextReply(timeoutMs: number): Promise<ReplyMessage> {
    if (this.#lines.length > 0) {
      return Promise.resolve(JSON.parse(this.#lines.shift()!) as ReplyMessage)
    }
    if (this.#closedError) return Promise.reject(this.#closedError)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending = undefined
        reject(new Error(`Timed out after ${timeoutMs} ms waiting for coordinator reply`))
      }, timeoutMs)
      this.#pending = {
        resolve: (line) => {
          clearTimeout(timer)
          resolve(JSON.parse(line) as ReplyMessage)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
    })
  }

  close(): void {
    this.#socket.destroy()
  }
}

async function sendControlMessage(
  message: RequestMessage,
  timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
): Promise<void> {
  const port = parsePort(process.env[LOCK_PORT_ENV])
  if (!port) return
  const client = await LeaseClient.connect(port, timeoutMs)
  try {
    client.send(message)
    await client.nextReply(timeoutMs)
  } finally {
    client.close()
  }
}

/** Registers a nested child runner with the outer runner so global teardown stops it on SIGINT. */
export async function registerManagedChild(pid: number, scratchDir: string): Promise<void> {
  await sendControlMessage({ type: Command.RegisterChild, key: '', pid, scratchDir })
}

/** Unregisters a nested child runner once its test has stopped and cleaned it up. */
export async function unregisterManagedChild(pid: number): Promise<void> {
  await sendControlMessage({ type: Command.UnregisterChild, key: '', pid }).catch(() => {})
}

async function relayPublishedOutcome(
  client: LeaseClient,
  targetDir: string,
  published: string,
  timeoutMs: number,
): Promise<void> {
  if (published === '') {
    client.send({ type: Command.Complete, key: targetDir })
    await client.nextReply(timeoutMs)
    return
  }
  client.send({ type: Command.Fail, key: targetDir, error: published })
  await client.nextReply(timeoutMs).catch(() => {})
}

async function buildAndPublishAtomically(
  targetDir: string,
  donePath: string,
  work: (stageDir: string) => Promise<void>,
): Promise<void> {
  const parent = dirname(targetDir)
  mkdirSync(parent, { recursive: true })
  const stageDir = await mkdtemp(join(parent, STAGE_PREFIX))
  try {
    await work(stageDir)
    if (existsSync(donePath)) {
      throw new Error(`Refusing to overwrite already-published target: ${targetDir}`)
    }
    await rm(targetDir, RM_OPTIONS)
    await rename(stageDir, targetDir)
    writeReadyMarkerAtomically(donePath, '')
  } catch (error) {
    await rm(stageDir, RM_OPTIONS)
    throw error
  }
}

/**
 * Runs `work` at most once across parallel workers for `targetDir`, building inside a fresh staging
 * directory and publishing via atomic rename. Published targets are immutable: if the builder dies
 * after renaming the ready marker, promoted waiters relay that outcome instead of touching the
 * target directory.
 */
export async function runOnceAcrossWorkers(
  targetDir: string,
  timeoutMs: number,
  work: (stageDir: string) => Promise<void>,
  options?: RunOnceOptions,
): Promise<void> {
  const donePath = `${targetDir}${READY_SUFFIX}`
  const existing = readReadyMarker(donePath)
  if (existing !== undefined) {
    if (existing !== '') throw new Error(existing)
    return
  }

  const port = options?.port ?? parsePort(process.env[LOCK_PORT_ENV])
  if (!port) {
    await buildAndPublishAtomically(targetDir, donePath, work)
    return
  }

  const client = await LeaseClient.connect(port, timeoutMs)
  try {
    client.send({ type: Command.Acquire, key: targetDir })
    const grant = await client.nextReply(timeoutMs)
    if (grant.type === Reply.Ready) return
    if (grant.type === Reply.Failed) throw new Error(grant.error ?? 'Seed build failed')

    // Recheck after obtaining the build lease so a published target is never removed or rebuilt.
    const published = readReadyMarker(donePath)
    if (published !== undefined) {
      await relayPublishedOutcome(client, targetDir, published, timeoutMs)
      if (published !== '') throw new Error(published)
      return
    }

    try {
      await buildAndPublishAtomically(targetDir, donePath, work)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeReadyMarkerAtomically(donePath, message)
      if (options?.beforeNotify) await options.beforeNotify()
      client.send({ type: Command.Fail, key: targetDir, error: message })
      await client.nextReply(timeoutMs).catch(() => {})
      throw error
    }

    if (options?.beforeNotify) await options.beforeNotify()
    client.send({ type: Command.Complete, key: targetDir })
    await client.nextReply(timeoutMs)
  } finally {
    client.close()
  }
}
