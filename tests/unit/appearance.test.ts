import { describe, expect, test } from 'bun:test'
import type { Terminal } from 'ghostty-webgpu'
import { TerminalSession } from 'ghostty-webgpu/core'
import { bindTerminalFont, TerminalStyles } from '../../src/terminal/appearance'
import type { TerminalAppearance } from '../../src/ui'
import { FakeDocument } from './wm/fake-dom'

const BACKDROP = '--wos-terminal-background'

test('a font specimen follows loaded faces and pixel density only while mounted', () => {
  const fonts = new EventTarget()
  const resolution = new EventTarget()
  const view = { devicePixelRatio: 1, matchMedia: () => resolution }
  const metrics = { fontBoundingBoxAscent: 14, fontBoundingBoxDescent: 4, width: 8.5 }
  const context = { measureText: () => metrics }
  const createElement = () => ({ getContext: () => context })
  const ownerDocument = { fonts, defaultView: view, createElement }
  const sample = { ownerDocument, style: {} } as unknown as HTMLElement
  const release = bindTerminalFont(sample, { size: 15, lineHeight: 0.92 })
  expect(sample.style).toMatchObject({
    fontWeight: '400',
    fontSize: '15px',
    lineHeight: '16px',
    letterSpacing: 'calc(8px - 1ch)',
  })
  metrics.fontBoundingBoxAscent = 16
  fonts.dispatchEvent(new Event('loadingdone'))
  expect(sample.style.lineHeight).toBe('18px')
  view.devicePixelRatio = 2
  resolution.dispatchEvent(new Event('change'))
  expect(sample.style.letterSpacing).toBe('calc(8.5px - 1ch)')
  release()
  metrics.width = 10
  fonts.dispatchEvent(new Event('loadingdone'))
  resolution.dispatchEvent(new Event('change'))
  expect(sample.style.letterSpacing).toBe('calc(8.5px - 1ch)')
})

function createStage(initial?: string) {
  const doc = new FakeDocument()
  const stage = doc.createElement('div')
  const writes: Array<{ name: string; value: string; priority: string }> = []
  const origSet = stage.style.setProperty.bind(stage.style)
  let currentPriority = ''
  Object.assign(stage.style, {
    getPropertyPriority: () => currentPriority,
    setProperty(name: string, value: string, priority = '') {
      writes.push({ name, value, priority })
      currentPriority = priority
      origSet(name, value)
    },
  })
  if (initial !== undefined) {
    origSet(BACKDROP, initial)
  }
  return { stage: stage as unknown as HTMLElement, writes }
}

function createTarget() {
  const calls: Parameters<Terminal['setAppearance']>[0][] = []
  const basePalette = Array.from({ length: 256 }, (_, index) => ({
    r: index,
    g: (index * 2) % 256,
    b: (index * 3) % 256,
  }))
  const black = { r: 0, g: 0, b: 0 }
  const rendererTheme = {
    background: black,
    cursor: black,
    foreground: black,
    minimumContrast: 1,
    selectionBackground: black,
    selectionForeground: black,
  }
  const target: Pick<Terminal, 'appearance' | 'setAppearance'> = {
    appearance: {
      backgroundOpacity: 0,
      colorScheme: 'dark',
      cursor: { blink: false, style: 'block' },
      font: {
        boldWeight: 700,
        family: 'monospace',
        letterSpacing: 0,
        lineHeight: 1.2,
        size: 16,
        weight: 400,
      },
      grid: { cellHeight: 16, cellWidth: 8, columns: 80, pixelRatio: 1, rows: 24 },
      rendererTheme,
      scrollbackByteLimit: undefined,
      scrollbackLimit: undefined,
      theme: { ...rendererTheme, palette: basePalette },
    },
    setAppearance(options) {
      calls.push(options)
      return { revision: calls.length }
    },
  }
  return { target, calls, basePalette }
}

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
      { font: { lineHeight: Number.NaN } },
      { font: { lineHeight: Infinity } },
      { font: { lineHeight: 0.49 } },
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

describe('TerminalStyles.bindBackdrop', () => {
  test('skips inline write on default background without prior override and writes on set()', () => {
    const { stage, writes } = createStage()
    const owner = new AbortController()
    const styles = new TerminalStyles()

    styles.bindBackdrop(stage, owner.signal)
    expect(writes).toEqual([])
    expect(stage.style.getPropertyValue(BACKDROP)).toBe('')

    owner.abort()
    expect(writes).toEqual([])

    const next = new AbortController()
    styles.bindBackdrop(stage, next.signal)
    expect(writes).toEqual([])

    styles.set({ palette: { background: '#203040' } })
    expect(writes).toEqual([{ name: BACKDROP, value: '#203040', priority: '' }])
    expect(stage.style.getPropertyValue(BACKDROP)).toBe('#203040')

    next.abort()
    expect(writes).toEqual([
      { name: BACKDROP, value: '#203040', priority: '' },
      { name: BACKDROP, value: '', priority: '' },
    ])
    expect(stage.style.getPropertyValue(BACKDROP)).toBe('')
  })

  test('writes immediately for non-default theme or existing inline override and restores on abort', () => {
    const custom = createStage()
    const owner = new AbortController()
    const styles = new TerminalStyles({ palette: { background: '#123456' } })
    styles.bindBackdrop(custom.stage, owner.signal)
    expect(custom.writes).toEqual([{ name: BACKDROP, value: '#123456', priority: '' }])
    owner.abort()
    expect(custom.stage.style.getPropertyValue(BACKDROP)).toBe('')

    const overridden = createStage('#abcdef')
    const second = new AbortController()
    const stock = new TerminalStyles()
    stock.bindBackdrop(overridden.stage, second.signal)
    expect(overridden.writes).toEqual([{ name: BACKDROP, value: '#11131a', priority: '' }])
    second.abort()
    expect(overridden.stage.style.getPropertyValue(BACKDROP)).toBe('#abcdef')
  })
})

describe('TerminalStyles initial theme snapshot and bind()', () => {
  test('snapshot matches Ghostty extended palette and bind() skips setAppearance() when already applied', async () => {
    const styles = new TerminalStyles({ palette: { background: '#123456' } })
    const initial = styles.snapshot()
    expect(initial.theme.palette).toHaveLength(256)
    expect(initial.theme.background).toEqual({ r: 0x12, g: 0x34, b: 0x56 })
    const session = await TerminalSession.create({
      appearance: { font: initial.font, theme: initial.theme, backgroundOpacity: 0 },
    })
    try {
      const stock = await TerminalSession.create()
      try {
        expect(initial.theme.palette.slice(16)).toEqual(stock.appearance.theme.palette.slice(16))
        expect(session.appearance.theme.background).toEqual({ r: 0x12, g: 0x34, b: 0x56 })
      } finally {
        stock.dispose()
      }
    } finally {
      session.dispose()
    }

    const { target, calls } = createTarget()
    const unbind = styles.bind(target, initial)
    expect(calls).toHaveLength(0)

    styles.set({ palette: { background: '#203040' } })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.theme?.background).toEqual({ r: 0x20, g: 0x30, b: 0x40 })

    unbind()
    styles.set({ palette: { background: '#304050' } })
    expect(calls).toHaveLength(1)
  })

  test('bind() still calls setAppearance() when styles changed while terminal was opening', () => {
    const styles = new TerminalStyles()
    const initial = styles.snapshot()
    styles.set({ palette: { background: '#203040' } })
    const { target, calls } = createTarget()

    styles.bind(target, initial)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.theme?.background).toEqual({ r: 0x20, g: 0x30, b: 0x40 })
  })
})
