import { expect, test } from 'bun:test'
import { resolveShellMode, SHELL_STORAGE_KEY } from '../../src/ui/shell/mode'
import { ShellMode } from '../../src/wm'

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const values = new Map(Object.entries(initial))
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  }
}

test('the query picks the mode and is remembered for later loads', () => {
  const storage = memoryStorage()
  expect(resolveShellMode('?shell=console', () => storage)).toBe(ShellMode.Console)
  expect(storage.getItem(SHELL_STORAGE_KEY)).toBe(ShellMode.Console)
  expect(resolveShellMode('', () => storage)).toBe(ShellMode.Console)
  expect(resolveShellMode('?shell=desktop', () => storage)).toBe(ShellMode.Desktop)
  expect(resolveShellMode('', () => storage)).toBe(ShellMode.Desktop)
})

test('unknown values fall back to the remembered mode, else Desktop', () => {
  const storage = memoryStorage({ [SHELL_STORAGE_KEY]: ShellMode.Console })
  expect(resolveShellMode('?shell=kiosk', () => storage)).toBe(ShellMode.Console)
  expect(resolveShellMode('?shell=kiosk', () => memoryStorage())).toBe(ShellMode.Desktop)
  const junk = memoryStorage({ [SHELL_STORAGE_KEY]: 'tablet' })
  expect(resolveShellMode('', () => junk)).toBe(ShellMode.Desktop)
})

test('blocked storage still honors the query and defaults to Desktop', () => {
  const blocked = (): Storage => {
    throw new DOMException('denied', 'SecurityError')
  }
  expect(resolveShellMode('?shell=console', blocked)).toBe(ShellMode.Console)
  expect(resolveShellMode('', blocked)).toBe(ShellMode.Desktop)
})
