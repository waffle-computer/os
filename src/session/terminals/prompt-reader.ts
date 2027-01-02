import { DIRECTORY_STYLE, ERROR_MARK, INPUT_MARK, PROMPT_MARK, type RenderPrompt } from './prompt'
import { HOME } from '../storage'

interface PromptDisplay {
  inputRow: boolean
  geometry(): { columns: number; rows: number }
  replace(folder: string, marks: readonly string[], text: string, signal: AbortSignal): void
}

const MARKS = [INPUT_MARK, ERROR_MARK]
const ESC = 0x1b
const ESCAPE = String.fromCharCode(ESC)
const START = new TextEncoder().encode(ESCAPE + ']' + PROMPT_MARK)
const BELL = '\x07'
const INPUT = '\x1b]133;P;k=i' + BELL
const END = '\x1b]133;B' + BELL
const MAX_MARK = 8192
const MAX_DEPTH = 64
const CONTROL = /[\p{Cc}\uFFFD]/u
const ECHO = new RegExp(ESCAPE + '\\[[0-9;]*[ABCDGHJKPX@m]', 'g')

function directory(quoted: string) {
  // Only the single-quoted form of Bash @Q. Never interpret ANSI-C or shell syntax.
  if (!quoted.startsWith("'") || !quoted.endsWith("'") || CONTROL.test(quoted)) return
  const parts = quoted.slice(1, -1).split("'\\''")
  if (parts.some((part) => part.includes("'"))) return
  const path = parts.join("'")
  if (path !== HOME && !path.startsWith(HOME + '/')) return
  if (path.split('/').length > MAX_DEPTH) return
  return path
}

function echo(text: string, display: PromptDisplay) {
  if (!CONTROL.test(text)) return true
  const lf = text.lastIndexOf('\n')
  const end = text.lastIndexOf(END)
  if (lf >= 0 || end >= 0) display.inputRow = end > lf
  return !CONTROL.test(
    text
      .replaceAll(END, '')
      .replaceAll(INPUT, '')
      .replace(ECHO, '')
      .replaceAll('\b', '')
      .replaceAll('\r', '')
      .replaceAll('\n', '')
      .replaceAll(BELL, ''),
  )
}

function joined(head: Uint8Array, tail: Uint8Array) {
  const bytes = new Uint8Array(head.length + tail.length)
  bytes.set(head)
  bytes.set(tail, head.length)
  return bytes
}

function lastMark(bytes: Uint8Array) {
  let partial = -1
  let at = bytes.lastIndexOf(ESC)
  while (at >= 0) {
    const count = Math.min(START.length, bytes.length - at)
    if (START.subarray(0, count).every((value, i) => value === bytes[at + i])) {
      if (count === START.length) return at
      partial = at
    }
    if (!at) break
    at = bytes.lastIndexOf(ESC, at - 1)
  }
  return partial
}

/** Decode only whole candidates. Unrelated program output can end in any byte. */
class Marks {
  private partial?: Uint8Array
  private readonly decoder = new TextDecoder()

  take(chunk: Uint8Array, editing: boolean, display: PromptDisplay) {
    if (!this.partial && !editing && !chunk.includes(ESC)) return
    const bytes = this.partial ? joined(this.partial, chunk) : chunk
    this.partial = undefined
    const start = lastMark(bytes)
    if (start < 0) {
      if (editing && !echo(this.decoder.decode(bytes), display)) return { cwd: undefined }
      return
    }
    const candidate = bytes.subarray(start)
    const text = this.decoder.decode(candidate)
    const end = text.indexOf(END)
    if (end < 0 && candidate.length <= MAX_MARK) this.partial = candidate.slice()
    if (end < 0 || end > MAX_MARK || !echo(text.slice(end), display)) return { cwd: undefined }
    const close = text.indexOf(BELL)
    if (close < START.length || close >= end) return { cwd: undefined }
    return { cwd: directory(text.slice(START.length, close)) }
  }
}

export class PromptReader {
  private marks = new Marks()
  private active?: AbortController
  private lastEdit = 0

  constructor(private readonly render: RenderPrompt) {}

  clear() {
    this.active?.abort()
    this.active = undefined
    this.marks = new Marks()
  }

  editing() {
    if (this.active) this.lastEdit = performance.now()
  }

  written(bytes: Uint8Array, display: PromptDisplay) {
    try {
      const mark = this.marks.take(bytes, Boolean(this.active), display)
      if (!mark) {
        // Input can also arrive from a following tab.
        if (bytes.length) this.editing()
        return
      }
      this.active?.abort()
      this.active = undefined
      if (mark.cwd) this.begin(mark.cwd, display)
    } catch {
      this.clear()
    }
  }

  private begin(cwd: string, display: PromptDisplay) {
    const { columns, rows } = display.geometry()
    const turn = new AbortController()
    this.active = turn
    const path = '~' + cwd.slice(HOME.length)
    const parts = path.split('/')
    const folder = parts.length > 2 ? '…/' + parts.slice(-2).join('/') : path
    const update = (text: string) => {
      if (!turn.signal.aborted)
        display.replace(ESCAPE + '[' + DIRECTORY_STYLE + folder + ' ', MARKS, text, turn.signal)
    }
    this.render({ cwd, columns, rows, signal: turn.signal, update, lastEdit: () => this.lastEdit })
  }
}
