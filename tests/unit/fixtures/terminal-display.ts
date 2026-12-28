import type { FirstShellDisplay } from '../../../src/session/session'
import {
  INITIAL_GRID,
  type ByteOutput,
  type LocalDisplay,
  type MirrorDisplay,
  type TerminalDisplay,
} from '../../../src/session/terminal-display'

export const TEXT_FORMAT = 'fixture-utf8'

/** A byte observer has no serializable parser. */
export function localDisplay(write: ByteOutput['write'] = () => {}): LocalDisplay {
  return { write, applySize() {}, serialize: () => undefined }
}

export function mirrorDisplay(frame: MirrorDisplay['frame'] = () => {}): TerminalDisplay {
  return { ...localDisplay(), frame }
}

/** The first window reserves this same display before the first console byte. */
export function firstDisplay(proposal = INITIAL_GRID) {
  const seen: string[] = []
  const parsed: Uint8Array[] = []
  let reply: Parameters<FirstShellDisplay['bindReply']>[0]
  let grid = INITIAL_GRID
  const display = {
    proposal: () => proposal,
    applySize(size) {
      grid = size
    },
    write(bytes) {
      parsed.push(bytes.slice())
      seen.push(new TextDecoder().decode(bytes))
    },
    clear() {
      seen.length = 0
      parsed.length = 0
      grid = INITIAL_GRID
    },
    bindReply(send) {
      reply = send
    },
    serialize(expected) {
      if (grid.cols !== expected.cols || grid.rows !== expected.rows) return
      return Buffer.concat(parsed)
    },
  } satisfies FirstShellDisplay
  return { display, seen, answer: (bytes: Uint8Array) => reply?.(bytes) }
}

/** Test renderer with a fixed fit proposal and an independently applied grid. */
export function parserOutput(clear: () => void, restart: () => void, prepared?: FirstShellDisplay) {
  let grant: AbortSignal | undefined
  let grid = INITIAL_GRID
  const display = {
    get grant() {
      return grant
    },
    proposal: () => prepared?.proposal() ?? INITIAL_GRID,
    geometry: () => ({ columns: grid.cols, rows: grid.rows }),
    applySize(size) {
      grid = size
      return prepared?.applySize(size)
    },
    serialize: (expected) => prepared?.serialize(expected),
    async write(bytes: Uint8Array) {
      await prepared?.write(bytes)
    },
    async frame(frame, signal) {
      signal.throwIfAborted()
      if (frame.isCut || frame.state) {
        grant = signal
        restart()
      }
      if (grant !== signal) throw new Error('Stale parser')
      await display.applySize(frame)
      await display.write(frame.bytes)
    },
    clear() {
      grant = undefined
      grid = INITIAL_GRID
      clear()
    },
  } satisfies TerminalDisplay & {
    readonly grant: AbortSignal | undefined
    proposal(): typeof INITIAL_GRID
    geometry(): { columns: number; rows: number }
    clear(): void
  }
  return display
}
