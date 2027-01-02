import type { ProgramState } from './catalog'
import type { Confirmation } from './ownership'
import type { HostConfirmationPort } from './session-contract'
import type { storageInfo } from './storage'
import { describe } from './storage'

export const HostCommand = {
  Pkg: 'pkg',
  Status: 'status',
  Save: 'save',
  Reset: 'reset',
} as const

export const PkgAction = {
  List: 'list',
  Install: 'install',
  Clean: 'clean',
} as const

export const ExitCode = {
  Ok: 0,
  Error: 1,
  Usage: 2,
} as const

export interface StatusSnapshot {
  readonly cols?: number
  readonly rows?: number
  readonly backend: string
  readonly total: number
  readonly installed: number
  readonly pending: number
  readonly onDemand: number
  readonly failed: number
  readonly image: string
  readonly generation: string
  readonly held: readonly string[]
  readonly storage: Awaited<ReturnType<typeof storageInfo>>
}

export interface ProgramEntry {
  readonly name: string
  readonly package: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly state: { readonly kind: ProgramState }
}

export type CheckpointResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string }

export interface HostCommandDelegate {
  status(): Promise<StatusSnapshot>
  listPrograms(): readonly ProgramEntry[]
  installProgram(name: string, signal: AbortSignal): Promise<void>
  cleanImages(confirm: Confirmation, signal: AbortSignal): Promise<boolean>
  checkpoint(): Promise<CheckpointResult>
  confirmReset(signal: AbortSignal): Promise<boolean>
  confirmClean(paths: readonly string[], signal: AbortSignal): Promise<boolean>
  triggerReset(): void
}

interface CommandSession extends Omit<
  HostCommandDelegate,
  keyof HostConfirmationPort | 'triggerReset'
> {
  readonly confirmations?: HostConfirmationPort
  resetHome(): Promise<void>
}

/** What the guest's commands may do to the session. `waiting` ends the questions of one boot. */
export function commandDelegate(
  session: CommandSession,
  waiting: AbortSignal,
  current: () => boolean,
): HostCommandDelegate {
  const confirmation = (signal: AbortSignal) => AbortSignal.any([signal, waiting])
  return {
    status: () => session.status(),
    listPrograms: () => session.listPrograms(),
    installProgram: (name, signal) => session.installProgram(name, signal),
    cleanImages: (confirm, signal) => session.cleanImages(confirm, signal),
    checkpoint: () => session.checkpoint(),
    confirmReset: (signal) =>
      session.confirmations?.confirmReset(confirmation(signal)) ?? Promise.resolve(false),
    confirmClean: (paths, signal) =>
      session.confirmations?.confirmClean(paths, confirmation(signal)) ?? Promise.resolve(false),
    triggerReset: () => {
      if (current() && !waiting.aborted) void session.resetHome()
    },
  }
}

export interface HostCommandWriter {
  stdout(text: string): Promise<void>
  stderr(text: string): Promise<void>
  exit(code: number): Promise<void>
  error(message: string, code?: number): Promise<void>
}

export function formatStatusLines(snapshot: StatusSnapshot): string {
  const { backend, installed, total, pending, failed, image, held, cols, rows, storage } = snapshot
  const { usage, quota } = storage.estimate ?? {}
  const idle = snapshot.onDemand ? `, ${snapshot.onDemand} on demand` : ''
  const lines = [
    `/home/user on ${backend.toUpperCase()}`,
    `Storage: ${usage ?? 'unknown'} bytes used, ${quota ?? 'unknown'} bytes quota`,
    `Persisted: ${storage.persisted ?? 'unknown'}`,
    `Programs: ${installed}/${total} installed, ${pending} pending, ${failed} failed${idle}`,
    `Image: ${image}`,
  ]
  for (const id of held) {
    lines.push(`Saved edits in /.waffle/images/${id} (copy files, then run pkg clean)`)
  }
  if (cols !== undefined && rows !== undefined) lines.push(`Terminal: ${cols}x${rows}`)
  lines.push(
    '',
    'Apps    pkg list, pkg install NAME',
    '        pkg clean',
    'Files   save, sync',
    'System  status, reboot, poweroff',
    'Home    reset (erase home files)',
  )
  return lines.join('\n') + '\n'
}

async function runStatus(
  argv: readonly string[],
  delegate: HostCommandDelegate,
  writer: HostCommandWriter,
): Promise<void> {
  if (argv.length > 0) {
    await writer.error('This command takes no arguments.', ExitCode.Usage)
    return
  }
  const snapshot = await delegate.status()
  await writer.stdout(formatStatusLines(snapshot))
  await writer.exit(ExitCode.Ok)
}

async function runSave(
  argv: readonly string[],
  delegate: HostCommandDelegate,
  writer: HostCommandWriter,
): Promise<void> {
  if (argv.length > 0) {
    await writer.error('This command takes no arguments.', ExitCode.Usage)
    return
  }
  const result = await delegate.checkpoint()
  if (!result.ok) {
    await writer.error(result.error, ExitCode.Error)
    return
  }
  await writer.stdout('Synced /home/user to OPFS\n')
  await writer.exit(ExitCode.Ok)
}

async function runReset(
  argv: readonly string[],
  delegate: HostCommandDelegate,
  writer: HostCommandWriter,
  signal: AbortSignal,
): Promise<void> {
  if (argv.length > 0) {
    await writer.error('This command takes no arguments.', ExitCode.Usage)
    return
  }
  const confirmed = await delegate.confirmReset(signal)
  if (signal.aborted) return
  if (!confirmed) {
    await writer.error('Reset cancelled.', ExitCode.Error)
    return
  }
  await writer.stdout('Resetting /home/user...\n')
  await writer.exit(ExitCode.Ok)
  delegate.triggerReset()
}

async function runPkgClean(
  delegate: HostCommandDelegate,
  writer: HostCommandWriter,
  signal: AbortSignal,
): Promise<void> {
  const cleaned = await delegate.cleanImages(async (paths) => {
    if (paths.length > 0) {
      await writer.stdout(paths.join('\n') + '\n')
    }
    return delegate.confirmClean(paths, signal)
  }, signal)
  if (signal.aborted) return
  if (!cleaned) {
    await writer.error('Clean cancelled.', ExitCode.Error)
    return
  }
  await writer.exit(ExitCode.Ok)
}

async function runPkg(
  argv: readonly string[],
  delegate: HostCommandDelegate,
  writer: HostCommandWriter,
  signal: AbortSignal,
): Promise<void> {
  const [action, name] = argv
  if (action === PkgAction.List && argv.length === 1) {
    const text = delegate
      .listPrograms()
      .map((entry) => `${entry.name}  ${entry.state.kind}\n`)
      .join('')
    if (text) await writer.stdout(text)
    await writer.exit(ExitCode.Ok)
    return
  }
  if (action === PkgAction.Clean && argv.length === 1) {
    await runPkgClean(delegate, writer, signal)
    return
  }
  if (action === PkgAction.Install && name && argv.length === 2) {
    await delegate.installProgram(name, signal)
    if (signal.aborted) return
    await writer.stdout(`${name} ready\n`)
    await writer.exit(ExitCode.Ok)
    return
  }
  await writer.error('Use pkg list, pkg install NAME or pkg clean', ExitCode.Usage)
}

export async function dispatchHostCommand(
  cmd: string,
  argv: readonly string[],
  delegate: HostCommandDelegate,
  writer: HostCommandWriter,
  signal: AbortSignal,
): Promise<void> {
  try {
    if (cmd === HostCommand.Status) return await runStatus(argv, delegate, writer)
    if (cmd === HostCommand.Save) return await runSave(argv, delegate, writer)
    if (cmd === HostCommand.Reset) return await runReset(argv, delegate, writer, signal)
    if (cmd === HostCommand.Pkg) return await runPkg(argv, delegate, writer, signal)
    await writer.error(`Unsupported host command: ${cmd}`, ExitCode.Usage)
  } catch (error) {
    if (signal.aborted) return
    await writer.error(describe(error), ExitCode.Error)
  }
}
