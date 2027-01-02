import type { Runtime } from '@waffle-os/runtime'
import { decode, names, ROOT_OPTIONS } from '../disk'

const PROC = '/proc'
export const INIT_PID = 1
const PID_NAME = /^\d+$/
/** Fields of `/proc/<pid>/stat` after the name, which may itself hold spaces and brackets. */
const NAME_END = ') '
const FIELD_GAP = ' '
const Field = { State: 0, Parent: 1, Session: 3, Terminal: 4 } as const
export const ZOMBIE = 'Z'

const PTS = '/dev/pts'
/** The major device number of `/dev/pts/N`, whose minor number is N. */
const PTS_MAJOR = 136

/** A shell that is starting has a window waiting for it. */
const FIND_MS = 250
const WATCH_MS = 1_000

export type ProcessFiles = Pick<Runtime['filesystem'], 'root' | 'readFile'>

interface ProcessState {
  readonly state: string
  readonly parent: number
  readonly session: number
  /** The path of its controlling terminal, if that is a `/dev/pts/N`. */
  readonly terminal?: string
}

/** Splits a device number as libc's `major` and `minor` do. */
function terminalPath(device: number): string | undefined {
  const major = (device >> 8) & 0xfff
  if (major !== PTS_MAJOR) return undefined
  const minor = ((device >> 12) & 0xfff00) | (device & 0xff)
  return `${PTS}/${minor}`
}

function parseStat(bytes: Uint8Array): ProcessState {
  const text = decode(bytes)
  const fields = text.slice(text.lastIndexOf(NAME_END) + NAME_END.length).split(FIELD_GAP)
  return {
    state: fields[Field.State]!,
    parent: Number(fields[Field.Parent]),
    session: Number(fields[Field.Session]),
    terminal: terminalPath(Number(fields[Field.Terminal])),
  }
}

/** `undefined` once the process is gone. */
export async function processState(
  files: ProcessFiles,
  pid: number,
): Promise<ProcessState | undefined> {
  const stat = await files.readFile(`${PROC}/${pid}/stat`)
  return stat && parseStat(stat)
}

async function pids(files: ProcessFiles): Promise<number[]> {
  const root = await files.root(PROC, ROOT_OPTIONS)
  try {
    const entries = await names(root, '.')
    return entries.filter((name) => PID_NAME.test(name)).map(Number)
  } finally {
    await root.close()
  }
}

export interface LoginShell {
  readonly pid: number
  /** Which of the terminals it runs on. */
  readonly terminal: string
}

/** Init's child that leads a session on one of `terminals`. It takes that before the shell's file. */
async function lookForShell(
  files: ProcessFiles,
  terminals: readonly string[],
): Promise<LoginShell | undefined> {
  for (const pid of await pids(files)) {
    const found = await processState(files, pid)
    if (found?.parent !== INIT_PID || found.session !== pid) continue
    const { terminal } = found
    if (terminal && terminals.includes(terminal)) return { pid, terminal }
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Says that the process list failed, unless that is only because the boot is over. */
export function reportUnread(error: unknown, over: AbortSignal): void {
  if (!over.aborted) console.error('The process list could not be read.', error)
}

/**
 * Finds the shell that init starts on one of `terminals`, for a page that init can't tell. A shell
 * that isn't there yet is still starting, however long that takes, so this waits until it is there
 * or `signal` aborts. Rejects if the process list can't be read.
 */
export async function findLoginShell(
  files: ProcessFiles,
  terminals: readonly string[],
  signal: AbortSignal,
): Promise<LoginShell | undefined> {
  while (!signal.aborted) {
    const shell = await lookForShell(files, terminals)
    if (shell) return shell
    await pause(FIND_MS)
  }
}

/**
 * Waits until the process `pid` is gone or `signal` aborts. A kernel never uses a PID twice. The
 * first look is not at once, because init also hangs up when it halts the system, and then the end
 * of the boot is the news. Rejects if the process list can't be read.
 */
export async function shellEnded(
  files: ProcessFiles,
  pid: number,
  signal: AbortSignal,
): Promise<void> {
  await pause(WATCH_MS)
  while (!signal.aborted) {
    const found = await processState(files, pid)
    if (!found || found.state === ZOMBIE) return
    await pause(WATCH_MS)
  }
}
