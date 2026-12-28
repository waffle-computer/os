import { expect, test } from 'bun:test'
import { CARD_LOOK_STORAGE_KEY, storedCardLook } from '../../src/ui/shell/card-look'
import {
  peekShellMode,
  rememberShellMode,
  resolveShellMode,
  SHELL_STORAGE_KEY,
} from '../../src/ui/shell/mode'
import { ShellMode } from '../../src/shell-mode'
import { CardLook } from '../../src/wm/core'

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

test('peekShellMode reads query and storage without mutating localStorage', () => {
  const storage = memoryStorage()
  expect(peekShellMode('?shell=console&boot=menu', () => storage)).toBe(ShellMode.Console)
  expect(storage.length).toBe(0)
  expect(peekShellMode('?boot=menu', () => storage)).toBe(ShellMode.Desktop)
  expect(rememberShellMode(ShellMode.Console, () => storage)).toBe(true)
  expect(storage.getItem(SHELL_STORAGE_KEY)).toBe(ShellMode.Console)
  expect(peekShellMode('?boot=menu', () => storage)).toBe(ShellMode.Console)
  expect(peekShellMode('?shell=desktop&boot=menu', () => storage)).toBe(ShellMode.Desktop)
  expect(storage.getItem(SHELL_STORAGE_KEY)).toBe(ShellMode.Console)
})

test('unknown values fall back to the remembered mode, else Desktop', () => {
  const storage = memoryStorage({ [SHELL_STORAGE_KEY]: ShellMode.Console })
  expect(resolveShellMode('?shell=kiosk', () => storage)).toBe(ShellMode.Console)
  expect(resolveShellMode('?shell=kiosk', () => memoryStorage())).toBe(ShellMode.Desktop)
  const junk = memoryStorage({ [SHELL_STORAGE_KEY]: 'tablet' })
  expect(resolveShellMode('', () => junk)).toBe(ShellMode.Desktop)
})

test('blocked storage returns false from remember and still honors the query', () => {
  const blocked = (): Storage => {
    throw new DOMException('denied', 'SecurityError')
  }
  expect(rememberShellMode(ShellMode.Console, blocked)).toBe(false)
  expect(peekShellMode('?shell=console', blocked)).toBe(ShellMode.Console)
  expect(peekShellMode('', blocked)).toBe(ShellMode.Desktop)
  expect(resolveShellMode('?shell=console', blocked)).toBe(ShellMode.Console)
  expect(resolveShellMode('', blocked)).toBe(ShellMode.Desktop)
})

test('the window picker keeps the look it was given, and starts stacked', () => {
  const storage = memoryStorage()
  expect(storedCardLook(() => storage).read()).toBe(CardLook.Stacked)
  expect(storage.length).toBe(0)
  expect(storedCardLook(() => storage).remember(CardLook.Overlap)).toBe(true)
  expect(storedCardLook(() => storage).read()).toBe(CardLook.Overlap)
  storage.setItem(CARD_LOOK_STORAGE_KEY, 'fanned')
  expect(storedCardLook(() => storage).read()).toBe(CardLook.Stacked)
})
