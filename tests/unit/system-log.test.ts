import { expect, mock, test } from 'bun:test'
import { TerminalStyles } from '../../src/terminal/appearance'
import { PlainText, SystemLog } from '../../src/ui/system-log'
import { encode } from './fixtures/terminal-view'
import { FakeDocument, FakeEvent } from './wm/fake-dom'

/** The text of `parts`, each written on its own. */
function plain(...parts: string[]): string {
  const text = new PlainText()
  return parts.map((part) => text.read(encode(part))).join('')
}

test('control sequences go, whole or split anywhere', () => {
  const output =
    '\x1b[1;32mok\x1b[0m \x1b]0;title\x07a\x1b]8;;https://x.test\x1b\\link\x1b(B\x1bM\tend\x08\x7f\r\n'
  const expected = 'ok alink\tend\n'
  expect(plain(output)).toBe(expected)
  for (let at = 1; at < output.length; at++)
    expect(plain(output.slice(0, at), output.slice(at))).toBe(expected)
  expect(plain(...output)).toBe(expected)
})

test('a carriage return starts a line, and never two', () => {
  expect(plain('one\r\ntwo\r\r\nthree\n')).toBe('one\ntwo\nthree\n')
  expect(plain('one\r', '\ntwo')).toBe('one\ntwo')
  expect(plain('10%\r20%')).toBe('10%\n20%')
  expect(plain('one\r', '\r', '\r\ntwo')).toBe('one\ntwo')
  // Work that grew with the square of this would take minutes.
  expect(plain('\r'.repeat(1_000_000), '\ntwo')).toBe('\ntwo')
})

test('a character split between writes stays whole', () => {
  const bytes = encode('grün ✓')
  const text = new PlainText()
  expect(Array.from(bytes, (byte) => text.read(Uint8Array.of(byte))).join('')).toBe('grün ✓')
})

test('an escape that never ends holds back only so much', () => {
  const text = new PlainText()
  expect(text.read(encode('before\x1b]'))).toBe('before')
  expect(text.read(encode('x'.repeat(5000)))).toContain('xxx')
  expect(text.read(encode('after\n'))).toBe('after\n')
})

function log(clicked = () => {}) {
  const doc = new FakeDocument()
  const selection = { isCollapsed: true }
  Object.assign(doc, { getSelection: () => selection })
  const mount = doc.createElement('div')
  doc.body.append(mount)
  const styles = new TerminalStyles()
  const screen = new SystemLog(mount as unknown as HTMLElement, styles, clicked)
  return { mount, root: mount.children[0]!, screen, selection, styles }
}

test('the page keeps the newest lines in one text node', () => {
  const { root, screen } = log()
  const node = root.children[0]!.children[0]!
  screen.write(encode('first\n'))
  screen.notice('A note')
  screen.write(encode('open line'))
  screen.notice('Another')
  expect(screen.visibleLines()).toEqual(['first', 'A note', 'open line', 'Another', ''])
  for (let line = 0; line < 20_000; line++) screen.write(encode(`line ${line}\n`))
  expect(root.children[0]!.children).toEqual([node])
  const lines = screen.visibleLines()
  expect(lines.at(-2)).toBe('line 19999')
  expect(lines[0]).toMatch(/^line \d+$/)
  const size = lines.join('\n').length
  expect(size).toBeGreaterThan(48 * 1024)
  expect(size).toBeLessThanOrEqual(80 * 1024)
  screen.clear()
  expect(screen.visibleLines()).toEqual([''])
})

test('a line longer than the log keeps its end, and what came before it goes first', () => {
  const { screen } = log()
  screen.write(encode('before\n'))
  screen.write(encode(`${'x'.repeat(100_000)}end\n`))
  const lines = screen.visibleLines()
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatch(/^x{60000,65536}end$/)
  screen.write(encode('after\n'))
  expect(screen.visibleLines().slice(1)).toEqual(['after', ''])
})

test('it follows the font and colours of the terminals until it goes', () => {
  const { mount, root, screen, styles } = log()
  styles.set({ font: { size: 20 }, palette: { foreground: '#123456' } })
  expect(root.style).toMatchObject({ fontSize: '20px' })
  expect(root.style.getPropertyValue('--wos-log-foreground')).toBe('#123456')
  screen.dispose()
  expect(mount.children).toHaveLength(0)
  styles.set({ font: { size: 30 } })
  expect(root.style).toMatchObject({ fontSize: '20px' })
})

test('only a mouse click without a selection gives the keyboard back', () => {
  const clicked = mock(() => {})
  const { root, selection } = log(clicked)
  const click = (pointerType: string) =>
    root.dispatchEvent(Object.assign(new FakeEvent('click'), { pointerType }))
  click('mouse')
  expect(clicked).toHaveBeenCalledTimes(1)
  click('touch')
  selection.isCollapsed = false
  click('mouse')
  expect(clicked).toHaveBeenCalledTimes(1)
})
