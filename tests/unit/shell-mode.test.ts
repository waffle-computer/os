import { expect, test } from 'bun:test'
import { CARD_LOOK_STORAGE_KEY, storedCardLook } from '../../src/ui/shell/card-look'
import { peekShellMode, rememberShellMode, SHELL_STORAGE_KEY } from '../../src/ui/shell/mode'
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

test('only a committed query choice changes the mode on later loads', () => {
  const storage = memoryStorage()
  const get = () => storage
  for (const mode of [ShellMode.Console, ShellMode.Desktop]) {
    const previous = storage.getItem(SHELL_STORAGE_KEY)
    const selected = peekShellMode('?shell=' + mode, get)
    expect(selected).toBe(mode)
    expect(storage.getItem(SHELL_STORAGE_KEY)).toBe(previous)
    expect(rememberShellMode(selected, get)).toBe(true)
    expect(storage.getItem(SHELL_STORAGE_KEY)).toBe(mode)
    expect(peekShellMode('', get)).toBe(mode)
  }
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
  expect(peekShellMode('?shell=kiosk', () => storage)).toBe(ShellMode.Console)
  expect(peekShellMode('?shell=kiosk', () => memoryStorage())).toBe(ShellMode.Desktop)
  const junk = memoryStorage({ [SHELL_STORAGE_KEY]: 'tablet' })
  expect(peekShellMode('', () => junk)).toBe(ShellMode.Desktop)
  expect(junk.getItem(SHELL_STORAGE_KEY)).toBe('tablet')
})

test('blocked storage returns false from remember and still honors the query', () => {
  const blocked = (): Storage => {
    throw new DOMException('denied', 'SecurityError')
  }
  expect(rememberShellMode(ShellMode.Console, blocked)).toBe(false)
  expect(peekShellMode('?shell=console', blocked)).toBe(ShellMode.Console)
  expect(peekShellMode('', blocked)).toBe(ShellMode.Desktop)
  expect(peekShellMode('?shell=invalid', blocked)).toBe(ShellMode.Desktop)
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
