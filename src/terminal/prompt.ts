import type { Terminal } from 'ghostty-webgpu'

export interface PromptObserver {
  editing(): void
  written(bytes: Uint8Array, display: PromptHeader): void
  clear(): void
}

const SPACE = 0x20
const TILDE = 0x7e
const ESC = 0x1b
const READLINE_END = new TextEncoder().encode('\x1b[?2004l')
const COMMAND_START = new TextEncoder().encode('\x1b]133;C\x07')
const LF = 0x0a
const CR = 0x0d
const ESCAPE = String.fromCharCode(ESC)
const CSI = ESCAPE + '['
const SAVE_CURSOR = ESCAPE + '7'
const RESTORE_CURSOR = ESCAPE + '8'
const RESET = CSI + '0m'
const SGR = new RegExp(ESCAPE + '\\[[0-9;]*m', 'g')
const CONTROL = /\p{Cc}/u
type Display = Pick<
  Terminal,
  'geometry' | 'readLogicalLine' | 'lineCount' | 'measureTexts' | 'write' | 'writeAndReadGeometry'
>

function finished(bytes: Uint8Array, at: number) {
  if (bytes[at] !== ESC) return false
  return (
    READLINE_END.every((value, i) => bytes[at + i] === value) ||
    COMMAND_START.every((value, i) => bytes[at + i] === value)
  )
}

// Readline can print CRLF for history or completions while the edit is still live.
function boundary(bytes: Uint8Array) {
  const lf = bytes.indexOf(LF)
  const escape = bytes.indexOf(ESC)
  if (escape >= 0 && (lf < 0 || escape < lf)) {
    if (finished(bytes, escape)) return { end: escape, pending: false }
    return
  }
  if (lf < 0) return
  const pending = lf + 1 === bytes.length
  if (!pending && !finished(bytes, lf + 1)) return
  const end = lf > 0 && bytes[lf - 1] === CR ? lf - 1 : lf
  return { end, pending }
}

function shift(cells: number, forward: string, backward: string) {
  if (!cells) return ''
  return CSI + Math.abs(cells) + (cells > 0 ? forward : backward)
}

function replacePrefix(text: string, delta: number, previous = false) {
  return (
    SAVE_CURSOR +
    (previous ? CSI + 'A' : '') +
    '\r' +
    shift(delta, '@', 'P') +
    text +
    RESET +
    RESTORE_CURSOR +
    (previous ? '' : shift(delta, 'C', 'D'))
  )
}

interface Decoration {
  readonly signal: AbortSignal
  readonly folder: string
  readonly marks: readonly string[]
  readonly delta: number
  readonly history: string
  readonly paint: string
  readonly undo: string
}

/** Keep Readline's grid authoritative. Only shift cells between PTY writes. */
export class PromptHeader {
  private decoration?: Decoration
  private painted?: { undo: string; room: number }
  private clipped?: AbortSignal
  private pending?: string
  inputRow = true

  constructor(private readonly display: Display) {}

  geometry() {
    return this.display.geometry()
  }

  replace(original: string, marks: readonly string[], text: string, signal: AbortSignal) {
    if (signal === this.clipped) return
    const folder = original.replace(SGR, '')
    const plain = text.replace(SGR, '')
    if (CONTROL.test(plain) || CONTROL.test(folder)) return
    this.restore()
    this.decoration = undefined
    if (plain === folder) return
    const [before, after] = this.display.measureTexts([folder, plain]).texts
    if (!before || !after) return
    const delta = after.cells - before.cells
    this.decoration = {
      signal,
      folder,
      marks,
      delta,
      history: replacePrefix(text, delta, true),
      paint: replacePrefix(text, delta),
      undo: replacePrefix(original, -delta),
    }
    this.paint()
  }

  /** Commit a finished line to scrollback, including a last echo or ^C before CRLF. */
  prepare(bytes: Uint8Array) {
    if (this.pending) {
      if (finished(bytes, 0) && this.display.geometry().cursor.y > 0)
        this.display.write(this.pending)
      this.pending = undefined
    }
    if (!this.painted) return bytes
    // Printable ASCII advances both cursors equally until either line reaches its margin.
    if (
      bytes.length <= this.painted.room &&
      bytes.every((byte) => byte >= SPACE && byte <= TILDE)
    ) {
      this.painted.room -= bytes.length
      return bytes
    }
    const line = boundary(bytes)
    if (line?.end !== 0) this.restore()
    if (!line) return bytes
    const { end, pending } = line
    if (end) {
      this.display.write(bytes.subarray(0, end))
      this.paint()
    }
    if (pending && this.painted) {
      // Enter and bracketed-paste off can arrive in different PTY writes.
      this.restore()
      this.pending = this.decoration?.history
    }
    this.painted = undefined
    return bytes.subarray(end)
  }

  restore() {
    this.pending = undefined
    if (!this.painted) return
    this.display.write(this.painted.undo)
    this.painted = undefined
  }

  paint() {
    const change = this.decoration
    if (!change || !this.inputRow || this.painted || change.signal.aborted) return
    const display = this.display
    const { cursor, columns, rows } = display.geometry()
    if (cursor.pendingWrap || cursor.x + change.delta >= columns) return this.clip(change)
    const row = display.lineCount() - rows + cursor.y
    const line = display.readLogicalLine(row)
    if (!line?.complete || line.firstRow !== line.lastRow) return this.clip(change)
    if (!line.text.startsWith(change.folder)) return
    const input = line.text.slice(change.folder.length) + ' '
    if (!change.marks.some((mark) => input.startsWith(mark + ' '))) return
    const end = line.cells.at(-1)
    if (!end || end.x + end.width + change.delta >= columns) return this.clip(change)
    const mark = line.cells.find((cell) => cell.textStart === change.folder.length)
    if (!mark || (cursor.x && cursor.x <= mark.x)) return
    // A horizontal margin may be narrower than the grid. Probe before inserting cells.
    const start = display.writeAndReadGeometry(SAVE_CURSOR + '\r').cursor
    const edge = display.writeAndReadGeometry(CSI + columns + 'C').cursor
    display.write(RESTORE_CURSOR)
    if (start.x || edge.x !== columns - 1) return
    const home = cursor.x ? '' : '\r'
    display.write(change.paint + home)
    const used = Math.max(cursor.x, end.x + end.width) + Math.max(change.delta, 0)
    this.painted = { undo: change.undo + home, room: cursor.x ? columns - used - 1 : 0 }
  }

  private clip(change: Decoration) {
    this.clipped = change.signal
    this.decoration = undefined
  }
}
