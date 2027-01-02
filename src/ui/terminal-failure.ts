import type { ShellFailure } from '../session/session'
import { sentences } from '../session/state'
import { WasiErrno } from '../session/terminal-io'

const SHELL_FAILED = 'The shell could not start.'
const RELOAD_ADVICE = `${SHELL_FAILED} The site did not send a file it needs. Reload the page.`

type MissingFile = NonNullable<ShellFailure['file']>

/** Advice for a file whose download prevented the shell from starting. */
const UNREACHABLE = 'unreachable'
export function downloadAdvice(file: MissingFile) {
  if (file.reason === UNREACHABLE) return `${SHELL_FAILED} Check your connection and try again.`
  return RELOAD_ADVICE
}

const MEMORY_ADVICE = `${SHELL_FAILED} There is not enough memory. Close other tabs and try again.`
const BUSY = `${SHELL_FAILED} Too many programs are running.`

/** Why Console mode has no shell: init could not start it. Its Retry starts the system again. */
export function consoleFailed({ error, errno: code, file }: ShellFailure): string {
  if (file) return downloadAdvice(file)
  if (code === WasiErrno.ENOMEM) return MEMORY_ADVICE
  if (code === WasiErrno.EAGAIN) return `${BUSY} Try again.`
  return sentences(SHELL_FAILED, error)
}

export function refusal(title: string, reason?: string, code?: unknown): string {
  if (code === WasiErrno.ENOSPC) return 'Too many terminals are open. Close one to open another.'
  if (code === WasiErrno.ENOMEM || code === WasiErrno.EAGAIN) {
    return "There's no room for another terminal. Close a terminal, app or running program and try again."
  }
  return sentences(`${title} could not open.`, reason)
}
