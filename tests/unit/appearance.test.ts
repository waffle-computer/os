import { expect, test } from 'bun:test'
import { TerminalSession } from 'ghostty-webgpu/core'
import { TerminalStyles } from '../../src/terminal/appearance'
import type { TerminalAppearance } from '../../src/ui'

test('a single replacement reaches current and later terminals, preserving extended ANSI colors', async () => {
  const first = await TerminalSession.create()
  const second = await TerminalSession.create()
  try {
    const extended = first.appearance.theme.palette.slice(16)
    const styles = new TerminalStyles()
    const close = styles.bind(first)
    const stock = first.appearance
    const ansi = Array.from({ length: 16 }, () => '#012345')
    styles.set({ font: { size: 24 }, palette: { background: '#abcdef', ansi } })
    ansi.fill('#ffffff')
    const unbind = styles.bind(second)
    expect(second.appearance).toEqual(first.appearance)
    const { theme, font } = first.appearance
    expect(font.size).toBe(24)
    expect(theme.background).toEqual({ r: 171, g: 205, b: 239 })
    expect(theme.cursorText).toEqual(theme.background)
    expect(theme.palette[0]).toEqual({ r: 1, g: 35, b: 69 })
    expect(theme.palette.slice(16)).toEqual(extended)
    close()
    styles.set()
    expect(first.appearance.font.size).toBe(24)
    expect(second.appearance).toEqual(stock)
    unbind()
  } finally {
    first.dispose()
    second.dispose()
  }
})

test('invalid settings leave the live terminal and the next open untouched', async () => {
  const styles = new TerminalStyles({ font: { size: 20 } })
  const terminal = await TerminalSession.create()
  const close = styles.bind(terminal)
  try {
    const original = terminal.appearance
    const invalid: TerminalAppearance[] = [
      { font: { size: Number.NaN } },
      { font: { size: Infinity } },
      { font: { size: 0 } },
      { font: { family: '  ' } },
      { font: { family: 'var(--not-a-font)' } },
      { font: { size: 97 } },
      { palette: { background: '#123456aa' } },
      { palette: { foreground: 'invalid' } },
      { palette: { ansi: ['#000000'] } },
      { palette: { ansi: Array<string>(16) } },
      { font: { size: 28 }, palette: { selectionForeground: '#fffffg' } },
    ]
    for (const options of invalid) {
      expect(() => new TerminalStyles(options)).toThrow()
      expect(() => styles.set(options)).toThrow()
      expect(terminal.appearance).toBe(original)
      expect(styles.font.size).toBe(20)
    }
  } finally {
    close()
    terminal.dispose()
  }
})
