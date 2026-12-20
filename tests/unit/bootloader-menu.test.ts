import { expect, test } from 'bun:test'
import {
  BootDataset,
  BootKey,
  BootTarget,
  BootTrigger,
  BootView,
  DiagnosticsAction,
  ProbeGroup,
  ProbeStatus,
  cleanBootUrl,
  type ClipboardLike,
  type DiagnosticsReport,
  type FirmwareInfo,
} from '../../src/bootloader/contract'
import { formatDiagnosticsReport } from '../../src/bootloader/diagnostics'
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

function sampleReport(detail = 'accessible'): DiagnosticsReport {
  return {
    timestamp: '2026-12-20T19:45:00.000Z',
    sections: [
      {
        title: ProbeGroup.Capabilities,
        probes: [
          { label: 'Secure context', status: ProbeStatus.Pass, detail: 'secure · top-level' },
          { label: 'Atomics.waitAsync', status: ProbeStatus.Warn, detail: 'unavailable' },
        ],
      },
      {
        title: ProbeGroup.Storage,
        probes: [{ label: 'OPFS root', status: ProbeStatus.Pass, detail }],
      },
    ],
  }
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
  options: {
    defaultMode?: ShellModeValue
    onBoot?: (mode: ShellModeValue) => Promise<void>
    runDiagnostics?: (firmware: FirmwareInfo, signal?: AbortSignal) => Promise<DiagnosticsReport>
    clipboard?: ClipboardLike | null
  } = {},
) {
  const doc = new FakeDocument()
  const root = doc.createElement('section')
  doc.body.append(root)
  const handle = mountBootMenu({
    root: root as unknown as HTMLElement,
    defaultMode: options.defaultMode ?? ShellMode.Desktop,
    firmware: FIRMWARE,
    trigger: BootTrigger.Query,
    onBoot: options.onBoot ?? (async () => {}),
    runDiagnostics: options.runDiagnostics ?? (async () => sampleReport()),
    clipboard: options.clipboard,
  })
  const rows = collectButtons(root)
  const status = () => root.findFirst((el) => el.attributes.get('aria-live') === 'polite')!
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

test('resolveMenuKey wraps up/down, jumps Home/End, and activates 1/2/3/Enter/Space', () => {
  expect(resolveMenuKey(BootKey.ArrowDown, 0, 3)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.ArrowDown, 2, 3)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.ArrowUp, 0, 3)).toEqual({ kind: MenuActionKind.Move, index: 2 })
  expect(resolveMenuKey(BootKey.Next, 0, 3)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.Prev, 1, 3)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.Home, 2, 3)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.End, 0, 3)).toEqual({ kind: MenuActionKind.Move, index: 2 })
  expect(resolveMenuKey(BootKey.One, 1, 3)).toEqual({ kind: MenuActionKind.Activate, index: 0 })
  expect(resolveMenuKey(BootKey.Two, 0, 3)).toEqual({ kind: MenuActionKind.Activate, index: 1 })
  expect(resolveMenuKey(BootKey.Three, 0, 3)).toEqual({ kind: MenuActionKind.Activate, index: 2 })
  expect(resolveMenuKey(BootKey.Three, 0, 2)).toBeNull()
  expect(resolveMenuKey(BootKey.Enter, 2, 3)).toEqual({ kind: MenuActionKind.Activate, index: 2 })
  expect(resolveMenuKey(BootKey.Space, 0, 3)).toEqual({ kind: MenuActionKind.Activate, index: 0 })
  expect(resolveMenuKey('4', 0, 3)).toBeNull()
})

test('renders Desktop, Console, and Diagnostics targets with injected firmware metadata and clean ARIA', () => {
  const { root, rows, handle } = mountFixture({ defaultMode: ShellMode.Console })
  expect(rows).toHaveLength(3)
  expect(rows[0]!.dataset[BootDataset.Target]).toBe(BootTarget.Desktop)
  expect(rows[1]!.dataset[BootDataset.Target]).toBe(BootTarget.Console)
  expect(rows[2]!.dataset[BootDataset.Target]).toBe(BootTarget.Diagnostics)
  expect(allText(root)).toContain('v0.0.207 · ABI 8')
  expect(allText(root)).toContain('1-3')
  expect(allText(root)).not.toContain('Reset workspace')
  expect(allText(rows[0]!)).not.toContain('DEFAULT')
  expect(allText(rows[1]!)).toContain('DEFAULT')
  expect(allText(rows[2]!)).toContain('READ-ONLY')
  expect(rows[0]!.tabIndex).toBe(-1)
  expect(rows[1]!.tabIndex).toBe(0)
  expect(rows[2]!.tabIndex).toBe(-1)
  expect(rows[1]!.dataset[BootDataset.Selected]).toBe('true')
  expect(root.findFirst((el) => ['HEADER', 'NAV', 'DIALOG'].includes(el.tagName))).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'alertdialog')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'menu')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'status')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'group')).not.toBeNull()
  handle.dispose()
})

test('keyboard navigation moves focus and roving tabIndex while ignoring modified chords', () => {
  const { doc, rows, handle } = mountFixture({ defaultMode: ShellMode.Desktop })
  expect(doc.activeElement).toBe(rows[0]!)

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
  pressKey(doc, BootKey.ArrowDown)
  expect(doc.activeElement).toBe(rows[2]!)
  expect(rows[2]!.tabIndex).toBe(0)
  expect(rows[1]!.tabIndex).toBe(-1)

  pressKey(doc, BootKey.ArrowDown)
  expect(doc.activeElement).toBe(rows[0]!)
  pressKey(doc, BootKey.Prev)
  expect(doc.activeElement).toBe(rows[2]!)
  pressKey(doc, BootKey.Home)
  expect(doc.activeElement).toBe(rows[0]!)
  pressKey(doc, BootKey.End)
  expect(doc.activeElement).toBe(rows[2]!)

  handle.dispose()
  expect(doc.body.listenerCount('keydown')).toBe(0)
})

test('digit shortcuts activate immediately and single-flight lock blocks concurrent boots', async () => {
  const started: ShellModeValue[] = []
  const pending = Promise.withResolvers<void>()
  const { doc, root, rows, status, handle } = mountFixture({
    defaultMode: ShellMode.Desktop,
    onBoot: async (mode) => {
      started.push(mode)
      await pending.promise
    },
  })

  pressKey(doc, BootKey.Two)
  expect(started).toEqual([ShellMode.Console])
  expect(root.dataset[BootDataset.Busy]).toBe('true')
  expect(allText(status())).toContain('Starting /dev/console...')
  expect(Reflect.get(rows[0]!, 'disabled')).toBe(true)
  expect(Reflect.get(rows[1]!, 'disabled')).toBe(true)
  expect(Reflect.get(rows[2]!, 'disabled')).toBe(true)

  pressKey(doc, BootKey.One)
  pressKey(doc, BootKey.Three)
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
  const { doc, root, rows, status, handle } = mountFixture({
    defaultMode: ShellMode.Desktop,
    onBoot: async (mode) => {
      attempts.push(mode)
      if (failOnce) {
        failOnce = false
        throw new Error('Chunk fetch failed')
      }
    },
  })

  pressKey(doc, BootKey.Enter)
  await flushMicrotasks()

  expect(attempts).toEqual([ShellMode.Desktop])
  expect(root.dataset[BootDataset.Busy]).toBeUndefined()
  expect(Reflect.get(rows[0]!, 'disabled')).toBe(false)
  expect(status().dataset[BootDataset.Error]).toBe('true')
  expect(allText(status())).toContain('Chunk fetch failed')
  expect(doc.activeElement).toBe(rows[0]!)

  pressKey(doc, BootKey.Two)
  await Promise.resolve()
  expect(attempts).toEqual([ShellMode.Desktop, ShellMode.Console])
  handle.dispose()
})

test('transient boot failure moves DEFAULT badge to the attempted target and preserves Diagnostics READ-ONLY badge', async () => {
  const { doc, rows, handle } = mountFixture({
    defaultMode: ShellMode.Desktop,
    onBoot: async () => {
      throw new Error('Transient load error')
    },
  })

  expect(allText(rows[0]!)).toContain('DEFAULT')
  expect(allText(rows[1]!)).not.toContain('DEFAULT')
  expect(allText(rows[2]!)).toContain('READ-ONLY')

  pressKey(doc, BootKey.Two)
  await flushMicrotasks()

  expect(allText(rows[0]!)).not.toContain('DEFAULT')
  expect(allText(rows[1]!)).toContain('DEFAULT')
  expect(allText(rows[2]!)).toContain('READ-ONLY')
  handle.dispose()
})

test('Diagnostics sub-view renders loading state, disables 1-3 digit jumps, handles c/r/Esc, and aborts stale runs', async () => {
  const booted: ShellModeValue[] = []
  const copied: string[] = []
  const runs: {
    signal: AbortSignal | undefined
    deferred: PromiseWithResolvers<DiagnosticsReport>
  }[] = []

  const { doc, root, rows, status, handle } = mountFixture({
    defaultMode: ShellMode.Desktop,
    onBoot: async (mode) => {
      booted.push(mode)
    },
    runDiagnostics: (_firmware, signal) => {
      const deferred = Promise.withResolvers<DiagnosticsReport>()
      runs.push({ signal, deferred })
      return deferred.promise
    },
    clipboard: {
      writeText: async (text) => {
        copied.push(text)
      },
    },
  })

  // Digit 3 opens Diagnostics immediately.
  pressKey(doc, BootKey.Three)
  expect(root.dataset[BootDataset.View]).toBe(BootView.Diagnostics)
  expect(allText(root)).toContain('WAFFLE OS FIRMWARE // DIAGNOSTICS')
  expect(allText(root)).toContain('v0.0.207 · ABI 8')
  expect(allText(root)).toContain('Running read-only probes...')
  expect(root.findFirst((el) => el.classList.contains('wos-tui-loader'))).not.toBeNull()
  expect(runs).toHaveLength(1)

  const copyBtn = root.findFirst((el) => el.dataset[BootDataset.Action] === DiagnosticsAction.Copy)!
  const backBtn = root.findFirst((el) => el.dataset[BootDataset.Action] === DiagnosticsAction.Back)!
  expect(Reflect.get(copyBtn, 'disabled')).toBe(true)
  expect(doc.activeElement).toBe(backBtn)

  // Digit keys 1-3 are completely disabled inside Diagnostics.
  expect(pressKey(doc, BootKey.One).defaultPrevented).toBe(false)
  expect(pressKey(doc, BootKey.Two).defaultPrevented).toBe(false)
  expect(pressKey(doc, BootKey.Three).defaultPrevented).toBe(false)
  expect(booted).toEqual([])

  // Press 'r' while first run is in flight: cancels first run and ignores stale resolution.
  expect(pressKey(doc, BootKey.Rerun).defaultPrevented).toBe(true)
  expect(runs).toHaveLength(2)
  expect(runs[0]!.signal?.aborted).toBe(true)
  expect(runs[1]!.signal?.aborted).toBe(false)

  // Stale first run resolves late — must NOT overwrite loading state or enable copy.
  runs[0]!.deferred.resolve(sampleReport('stale-result'))
  await flushMicrotasks()
  expect(allText(root)).not.toContain('stale-result')
  expect(Reflect.get(copyBtn, 'disabled')).toBe(true)

  // Fresh second run resolves — renders WOS table + semantic badges and enables copy.
  const fresh = sampleReport('fresh-result')
  runs[1]!.deferred.resolve(fresh)
  await flushMicrotasks()
  expect(allText(root)).toContain('fresh-result')
  expect(root.findFirst((el) => el.classList.contains('wos-tui-table'))).not.toBeNull()
  expect(root.findFirst((el) => el.classList.contains('wos-tui-badge-ok'))).not.toBeNull()
  expect(root.findFirst((el) => el.classList.contains('wos-tui-badge-warn'))).not.toBeNull()
  expect(Reflect.get(copyBtn, 'disabled')).toBe(false)

  // Press 'c' copies formatted ASCII report and announces success.
  expect(pressKey(doc, BootKey.Copy).defaultPrevented).toBe(true)
  await flushMicrotasks()
  expect(copied).toEqual([formatDiagnosticsReport(fresh)])
  expect(allText(status())).toBe('Report copied')
  expect(status().dataset[BootDataset.Error]).toBeUndefined()

  // Press 'r' then 'Esc' while in flight: aborts run and returns focus to [3] Diagnostics.
  pressKey(doc, BootKey.Rerun)
  expect(runs).toHaveLength(3)
  expect(pressKey(doc, BootKey.Escape).defaultPrevented).toBe(true)
  expect(runs[2]!.signal?.aborted).toBe(true)
  expect(root.dataset[BootDataset.View]).toBe(BootView.Root)
  expect(doc.activeElement).toBe(rows[2]!)
  expect(rows[2]!.dataset[BootDataset.Selected]).toBe('true')
  expect(booted).toEqual([])

  handle.dispose()
})

test('Diagnostics copy reports crisp non-throwing fallback when clipboard is blocked or unavailable', async () => {
  const blocked = mountFixture({
    clipboard: {
      writeText: async () => {
        throw new Error('NotAllowedError')
      },
    },
  })
  pressKey(blocked.doc, BootKey.Three)
  await flushMicrotasks()
  pressKey(blocked.doc, BootKey.Copy)
  await flushMicrotasks()
  expect(allText(blocked.status())).toBe('Clipboard blocked by browser')
  expect(blocked.status().dataset[BootDataset.Error]).toBe('true')
  blocked.handle.dispose()

  const missing = mountFixture({ clipboard: null })
  pressKey(missing.doc, BootKey.Three)
  await flushMicrotasks()
  pressKey(missing.doc, BootKey.Copy)
  await flushMicrotasks()
  expect(allText(missing.status())).toBe('Clipboard blocked by browser')
  expect(missing.status().dataset[BootDataset.Error]).toBe('true')
  missing.handle.dispose()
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
