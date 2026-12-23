import type { Runtime } from '@waffle-os/runtime'
import { decode, names, ROOT_OPTIONS } from '../disk'

const PROC = '/proc'
const INIT_PID = 1
const PID_NAME = /^\d+$/
/** Fields of `/proc/<pid>/stat` after the name, which may itself hold spaces and brackets. */
const NAME_END = ') '
const FIELD_GAP = ' '
const Field = { State: 0, Parent: 1, Session: 3 } as const
const ZOMBIE = 'Z'

const LOOK_MS = 1_000
/** Init starts the shell right away. One that never shows up in this time isn't coming. */
const FIND_LOOKS = 10

export type ProcessFiles = Pick<Runtime['filesystem'], 'root' | 'readFile'>

interface ProcessState {
  readonly state: string
  readonly parent: number
  readonly session: number
}

function parseStat(bytes: Uint8Array): ProcessState {
  const text = decode(bytes)
  const fields = text.slice(text.lastIndexOf(NAME_END) + NAME_END.length).split(FIELD_GAP)
  return {
    state: fields[Field.State]!,
    parent: Number(fields[Field.Parent]),
    session: Number(fields[Field.Session]),
  }
}

/** `undefined` once the process is gone. */
async function processState(files: ProcessFiles, pid: number): Promise<ProcessState | undefined> {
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

/** The login shell: init's child that leads a session of its own. */
async function findShell(files: ProcessFiles): Promise<number | undefined> {
  for (const pid of await pids(files)) {
    const found = await processState(files, pid)
    if (found?.parent === INIT_PID && found.session === pid) return pid
  }
}

/**
 * Waits for the end of the shell that init started without a connection to the page. Init reports
 * nothing then, and its own hold on `/dev/console` keeps the terminal open, so only the process
 * list tells. A kernel never uses a PID twice. Rejects if the list can't be read.
 */
export async function consoleShellEnded(
  files: ProcessFiles,
  signal: AbortSignal,
  lookMs = LOOK_MS,
): Promise<void> {
  const nextLook = () => new Promise((resolve) => setTimeout(resolve, lookMs))
  let pid = await findShell(files)
  for (let look = 1; pid === undefined && look < FIND_LOOKS && !signal.aborted; look++) {
    await nextLook()
    pid = await findShell(files)
  }
  while (pid !== undefined && !signal.aborted) {
    const found = await processState(files, pid)
    if (!found || found.state === ZOMBIE) return
    await nextLook()
  }
}
