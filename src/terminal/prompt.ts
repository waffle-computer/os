import type { Terminal } from 'ghostty-webgpu'

export interface PromptObserver {
  editing(): void
  written(bytes: Uint8Array, display: PromptHeader): void
  clear(): void
}

const ESCAPE = '\x1b'
const CSI = ESCAPE + '['
const SAVE_CURSOR = ESCAPE + '7'
const RESTORE_CURSOR = ESCAPE + '8'
const SCREEN_ORIGIN = CSI + '?6l'
const RESET = CSI + '0m'
const SGR = new RegExp(ESCAPE + '\\[[0-9;]*m', 'g')
const CONTROL = /\p{Cc}/u
type Display = Pick<
  Terminal,
  | 'geometry'
  | 'readLines'
  | 'readLogicalLine'
  | 'lineCount'
  | 'measureTexts'
  | 'write'
  | 'writeAndReadGeometry'
>

function fit(display: Display, styled: string, columns: number) {
  const plain = styled.replace(SGR, '')
  if (CONTROL.test(plain)) return
  const measured = display.measureTexts([plain]).texts[0]
  if (!measured) return
  if (measured.cells < columns) return { styled, plain: plain.trimEnd() }
  // Use the emulator's grapheme boundaries. Never leave a pending wrap.
  let room = columns - 2
  let end = 0
  for (const unit of measured.units) {
    room -= unit.cells
    if (room < 0) break
    end = unit.end
  }
  const short = plain.slice(0, end) + '…'
  return { styled: short, plain: short }
}

/** Only the row above Readline may change. All input and cursor motion still go through Bash. */
export class PromptHeader {
  constructor(private readonly display: Display) {}

  geometry() {
    return this.display.geometry()
  }

  replace(mark: string, previous: string, text: string, firstPaint: boolean) {
    const display = this.display
    const { cursor, columns, rows } = display.geometry()
    if (cursor.pendingWrap || columns < 3) return
    const first = display.lineCount() - rows
    const input = display.readLogicalLine(first + cursor.y)
    if (!input?.complete || !input.text.startsWith(mark)) return
    const row = input.firstRow - 1
    if (row < first) return
    const header = display.readLines(row, row + 1)[0]
    if (!header || header.wrapped || header.text !== previous) return
    const next = fit(display, text, columns)
    if (!next || (firstPaint && next.plain === previous)) return previous
    // DECSC/DECRC preserve the physical caret and origin mode together.
    // Use screen coordinates for the header. A right margin can still wrap
    // text onto the input row, so check how far Ghostty can move first.
    const target = CSI + (row - first + 1) + ';1H'
    const right = CSI + columns + 'C'
    const edge = display.writeAndReadGeometry(SAVE_CURSOR + SCREEN_ORIGIN + target + right).cursor
    if (edge.y !== row - first || edge.x !== columns - 1) {
      display.write(RESTORE_CURSOR)
      return
    }
    display.write(target + next.styled + RESET + CSI + 'K' + RESTORE_CURSOR)
    return next.plain
  }
}
