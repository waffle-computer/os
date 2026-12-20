import { expect, test } from 'bun:test'
import {
  BootDataset,
  BootKey,
  BootTarget,
  BootTrigger,
  cleanBootUrl,
  type FirmwareInfo,
} from '../../src/bootloader/contract'
import { MenuActionKind, mountBootMenu, resolveMenuKey } from '../../src/bootloader/menu'
import { SHELL_QUERY_PARAM } from '../../src/ui/shell/mode'
import { ShellMode, type ShellModeValue } from '../../src/wm/core'
import { FakeDocument, FakeEvent, type FakeElement } from './wm/fake-dom'

const FIRMWARE: FirmwareInfo = {
  runtimeVersion: '0.0.207',
  ghosttyVersion: '0.3.46',
  releaseTag: 'programs-v0.0.42',
  hostInterface: 8,
  familyCount: 14,
}

function collectButtons(root: FakeElement): FakeElement[] {
  const found: FakeElement[] = []
  function walk(node: FakeElement): void {
    if (node.tagName === 'BUTTON') found.push(node)
    for (const child of node.children) walk(child)
  }
  walk(root)
  return found
}

function allText(node: FakeElement): string {
  const parts: string[] = []
  if (node.textContent) parts.push(node.textContent)
  for (const child of node.children) parts.push(allText(child))
  return parts.join(' ')
}

function mountFixture(
  defaultMode: ShellModeValue = ShellMode.Desktop,
  onBoot: (mode: ShellModeValue) => Promise<void> = async () => {},
) {
  const doc = new FakeDocument()
  const root = doc.createElement('section')
  doc.body.append(root)
  const handle = mountBootMenu({
    root: root as unknown as HTMLElement,
    defaultMode,
    firmware: FIRMWARE,
    trigger: BootTrigger.Query,
    onBoot,
  })
  const rows = collectButtons(root)
  const status = root.findFirst((el) => el.attributes.get('aria-live') === 'polite')!
  return { doc, root, handle, rows, status }
}

function pressKey(
  doc: FakeDocument,
  key: string,
  modifiers: Partial<
    Pick<FakeEvent, 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey' | 'isComposing'>
  > = {},
) {
  const event = new FakeEvent('keydown', { key, ...modifiers })
  const target = doc.activeElement ?? doc.body
  target.dispatchEvent(event)
  return event
}

test('resolveMenuKey wraps up/down, jumps Home/End, and activates 1/2/Enter/Space', () => {
  expect(resolveMenuKey(BootKey.ArrowDown, 0, 2)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.ArrowDown, 1, 2)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.ArrowUp, 0, 2)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.Next, 0, 2)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.Prev, 1, 2)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.Home, 1, 2)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.End, 0, 2)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.One, 1, 2)).toEqual({ kind: MenuActionKind.Activate, index: 0 })
  expect(resolveMenuKey(BootKey.Two, 0, 2)).toEqual({ kind: MenuActionKind.Activate, index: 1 })
  expect(resolveMenuKey(BootKey.Enter, 1, 2)).toEqual({ kind: MenuActionKind.Activate, index: 1 })
  expect(resolveMenuKey(BootKey.Space, 0, 2)).toEqual({ kind: MenuActionKind.Activate, index: 0 })
  expect(resolveMenuKey('3', 0, 2)).toBeNull()
})

test('renders only Desktop and Console targets with injected firmware metadata and clean ARIA', () => {
  const { root, rows, handle } = mountFixture(ShellMode.Console)
  expect(rows).toHaveLength(2)
  expect(rows[0]!.dataset[BootDataset.Target]).toBe(BootTarget.Desktop)
  expect(rows[1]!.dataset[BootDataset.Target]).toBe(BootTarget.Console)
  expect(allText(root)).toContain('v0.0.207 · ABI 8')
  expect(allText(rows[0]!)).not.toContain('[DEFAULT]')
  expect(allText(rows[1]!)).toContain('[DEFAULT]')
  expect(rows[0]!.tabIndex).toBe(-1)
  expect(rows[1]!.tabIndex).toBe(0)
  expect(rows[0]!.dataset[BootDataset.Selected]).toBeUndefined()
  expect(rows[1]!.dataset[BootDataset.Selected]).toBe('true')
  expect(root.findFirst((el) => ['HEADER', 'NAV', 'DIALOG'].includes(el.tagName))).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'alertdialog')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'menu')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'status')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'group')).not.toBeNull()
  handle.dispose()
})

test('keyboard navigation moves focus and roving tabIndex while ignoring modified chords', () => {
  const { doc, rows, handle } = mountFixture(ShellMode.Desktop)
  expect(doc.activeElement).toBe(rows[0]!)

  // Modified chords pass straight through to the browser.
  const ctrlJ = pressKey(doc, BootKey.Next, { ctrlKey: true })
  const metaOne = pressKey(doc, BootKey.One, { metaKey: true })
  const altDown = pressKey(doc, BootKey.ArrowDown, { altKey: true })
  const composing = pressKey(doc, BootKey.Enter, { isComposing: true })
  expect(ctrlJ.defaultPrevented).toBe(false)
  expect(metaOne.defaultPrevented).toBe(false)
  expect(altDown.defaultPrevented).toBe(false)
  expect(composing.defaultPrevented).toBe(false)
  expect(doc.activeElement).toBe(rows[0]!)

  expect(pressKey(doc, BootKey.Next).defaultPrevented).toBe(true)
  expect(doc.activeElement).toBe(rows[1]!)
  expect(rows[1]!.tabIndex).toBe(0)
  expect(rows[0]!.tabIndex).toBe(-1)

  // Wrap around from last to first and back.
  pressKey(doc, BootKey.ArrowDown)
  expect(doc.activeElement).toBe(rows[0]!)
  pressKey(doc, BootKey.Prev)
  expect(doc.activeElement).toBe(rows[1]!)
  pressKey(doc, BootKey.Home)
  expect(doc.activeElement).toBe(rows[0]!)
  pressKey(doc, BootKey.End)
  expect(doc.activeElement).toBe(rows[1]!)

  handle.dispose()
  expect(doc.body.listenerCount('keydown')).toBe(0)
})

test('digit shortcuts activate immediately and single-flight lock blocks concurrent boots', async () => {
  const started: ShellModeValue[] = []
  const pending = Promise.withResolvers<void>()
  const { doc, root, rows, status, handle } = mountFixture(ShellMode.Desktop, async (mode) => {
    started.push(mode)
    await pending.promise
  })

  pressKey(doc, BootKey.Two)
  expect(started).toEqual([ShellMode.Console])
  expect(root.dataset[BootDataset.Busy]).toBe('true')
  expect(status.textContent).toBe('Starting /dev/console...')
  expect(Reflect.get(rows[0]!, 'disabled')).toBe(true)
  expect(Reflect.get(rows[1]!, 'disabled')).toBe(true)

  // Second digit, arrow, Enter, and click are all ignored while booting.
  pressKey(doc, BootKey.One)
  pressKey(doc, BootKey.ArrowUp)
  pressKey(doc, BootKey.Enter)
  rows[0]!.click()
  expect(started).toEqual([ShellMode.Console])

  pending.resolve()
  await Promise.resolve()
  handle.dispose()
})

test('unverified boot errors release the lock, show inline status, and allow retrying', async () => {
  const attempts: ShellModeValue[] = []
  let failOnce = true
  const { doc, root, rows, status, handle } = mountFixture(ShellMode.Desktop, async (mode) => {
    attempts.push(mode)
    if (failOnce) {
      failOnce = false
      throw new Error('Chunk fetch failed')
    }
  })

  pressKey(doc, BootKey.Enter)
  await Promise.resolve()
  await Promise.resolve()

  expect(attempts).toEqual([ShellMode.Desktop])
  expect(root.dataset[BootDataset.Busy]).toBeUndefined()
  expect(Reflect.get(rows[0]!, 'disabled')).toBe(false)
  expect(status.dataset[BootDataset.Error]).toBe('true')
  expect(status.textContent).toContain('Chunk fetch failed')
  expect(doc.activeElement).toBe(rows[0]!)

  pressKey(doc, BootKey.Two)
  await Promise.resolve()
  expect(attempts).toEqual([ShellMode.Desktop, ShellMode.Console])
  handle.dispose()
})

test('cleanBootUrl strips boot, deletes shell when saved, and pins shell when storage is blocked', () => {
  const savedDesktop = cleanBootUrl(
    'https://waffleos.dev/app/?boot=menu&shell=console#pane',
    ShellMode.Desktop,
    true,
    SHELL_QUERY_PARAM,
  )
  expect(savedDesktop.href).toBe('https://waffleos.dev/app/#pane')

  const blockedConsole = cleanBootUrl(
    'https://waffleos.dev/app/?boot=menu&other=1#pane',
    ShellMode.Console,
    false,
    SHELL_QUERY_PARAM,
  )
  expect(blockedConsole.href).toBe('https://waffleos.dev/app/?other=1&shell=console#pane')
})
