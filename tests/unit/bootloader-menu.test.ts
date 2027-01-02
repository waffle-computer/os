import { expect, test } from 'bun:test'
import {
  BootDataset,
  BootKey,
  BootState,
  BootTarget,
  BootView,
  DiagnosticsAction,
  ProbeGroup,
  ProbeStatus,
  cleanBootUrl,
  type BootSessionContext,
  type ClipboardLike,
  type DiagnosticsReport,
  type FirmwareInfo,
} from '../../src/bootloader/contract'
import { formatDiagnosticsReport } from '../../src/bootloader/diagnostics'
import { MenuActionKind, mountBootMenu, resolveMenuKey } from '../../src/bootloader/menu'
import { FailedLoad } from '../../src/session/load'
import { SHELL_QUERY_PARAM } from '../../src/ui/shell/mode'
import { ShellMode, type ShellModeValue } from '../../src/shell-mode'
import {
  allText,
  collectButtons,
  expectConsoleAnnouncement,
  flushMicrotasks,
  pressKey,
  slowBootLoad,
  TEST_FIRMWARE,
} from './fixtures/bootloader'
import { FakeDocument, FakeEvent } from './wm/fake-dom'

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

function mountFixture(
  options: {
    defaultMode?: ShellModeValue
    interrupt?: () => void
    onBoot?: (mode: ShellModeValue, context: BootSessionContext) => Promise<void>
    runDiagnostics?: (firmware: FirmwareInfo, signal?: AbortSignal) => Promise<DiagnosticsReport>
    clipboard?: ClipboardLike | null
  } = {},
) {
  const doc = new FakeDocument()
  const root = doc.createElement('section')
  doc.body.append(root)
  const staleDetails: string[] = []
  const handle = mountBootMenu({
    root: root as unknown as HTMLElement,
    defaultMode: options.defaultMode ?? ShellMode.Desktop,
    firmware: TEST_FIRMWARE,
    interrupt: options.interrupt,
    onBoot: options.onBoot ?? (async () => {}),
    onStaleLoad: (detail) => staleDetails.push(detail),
    runDiagnostics: options.runDiagnostics ?? (async () => sampleReport()),
    clipboard: options.clipboard,
  })
  const rows = collectButtons(root)
  const status = () => root.findFirst((el) => el.attributes.get('aria-live') === 'polite')!
  return { doc, root, handle, rows, status, staleDetails }
}

function expectFrozenConsole({ root, rows, status }: ReturnType<typeof mountFixture>) {
  expect(root.dataset[BootDataset.State]).toBe(BootState.Menu)
  expect(root.dataset[BootDataset.View]).toBe(BootView.Root)
  expect(root.dataset[BootDataset.Busy]).toBe('true')
  const buttons = collectButtons(root)
  expect(buttons).toHaveLength(4)
  for (const [index, button] of buttons.entries()) {
    expect(button).toBe(rows[index]!)
    expect(button.disabled).toBe(true)
  }
  expect(rows[1]!.dataset[BootDataset.Selected]).toBe('true')
  expectConsoleAnnouncement(status())
}

test('resolveMenuKey wraps up/down, jumps Home/End, and activates 1/2/3/4/Enter/Space', () => {
  expect(resolveMenuKey(BootKey.ArrowDown, 0, 4)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.ArrowDown, 3, 4)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.ArrowUp, 0, 4)).toEqual({ kind: MenuActionKind.Move, index: 3 })
  expect(resolveMenuKey(BootKey.Next, 0, 4)).toEqual({ kind: MenuActionKind.Move, index: 1 })
  expect(resolveMenuKey(BootKey.Prev, 1, 4)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.Home, 3, 4)).toEqual({ kind: MenuActionKind.Move, index: 0 })
  expect(resolveMenuKey(BootKey.End, 0, 4)).toEqual({ kind: MenuActionKind.Move, index: 3 })
  expect(resolveMenuKey(BootKey.One, 1, 4)).toEqual({ kind: MenuActionKind.Activate, index: 0 })
  expect(resolveMenuKey(BootKey.Two, 0, 4)).toEqual({ kind: MenuActionKind.Activate, index: 1 })
  expect(resolveMenuKey(BootKey.Three, 0, 4)).toEqual({ kind: MenuActionKind.Activate, index: 2 })
  expect(resolveMenuKey(BootKey.Three, 0, 2)).toBeNull()
  expect(resolveMenuKey(BootKey.Four, 0, 4)).toEqual({ kind: MenuActionKind.Activate, index: 3 })
  expect(resolveMenuKey(BootKey.Four, 0, 3)).toBeNull()
  expect(resolveMenuKey(BootKey.Enter, 3, 4)).toEqual({ kind: MenuActionKind.Activate, index: 3 })
  expect(resolveMenuKey(BootKey.Space, 0, 4)).toEqual({ kind: MenuActionKind.Activate, index: 0 })
  expect(resolveMenuKey('5', 0, 4)).toBeNull()
})

test('renders four numbered boot targets with a single default and no firmware banner', () => {
  const { root, rows, handle } = mountFixture({ defaultMode: ShellMode.Console })
  expect(rows).toHaveLength(4)
  expect(rows[0]!.dataset[BootDataset.Target]).toBe(BootTarget.Desktop)
  expect(rows[1]!.dataset[BootDataset.Target]).toBe(BootTarget.Console)
  expect(rows[2]!.dataset[BootDataset.Target]).toBe(BootTarget.Diagnostics)
  expect(rows[3]!.dataset[BootDataset.Target]).toBe(BootTarget.Reset)
  expect(allText(root)).not.toContain('WAFFLE OS FIRMWARE')
  expect(allText(root)).not.toContain('ABI')
  expect(root.findFirst((el) => el.tagName === 'H2')).toBeNull()
  expect(allText(root)).toContain('1-4')
  expect(rows.map((row) => row.attributes.get('aria-keyshortcuts'))).toEqual(['1', '2', '3', '4'])
  expect(rows.map((row) => allText(row)[0])).toEqual(['1', '2', '3', '4'])
  expect(allText(rows[0]!)).not.toContain('DEFAULT')
  expect(allText(rows[1]!)).toContain('DEFAULT')
  expect(allText(rows[2]!)).toContain('READ-ONLY')
  expect(allText(rows[3]!)).toContain('/home/user')
  expect(rows[0]!.tabIndex).toBe(-1)
  expect(rows[1]!.tabIndex).toBe(0)
  expect(rows[2]!.tabIndex).toBe(-1)
  expect(rows[3]!.tabIndex).toBe(-1)
  expect(rows[1]!.dataset[BootDataset.Selected]).toBe('true')
  expect(root.findFirst((el) => ['HEADER', 'NAV', 'DIALOG'].includes(el.tagName))).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'alertdialog')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'menu')).toBeNull()
  expect(root.findFirst((el) => el.attributes.get('role') === 'status')).toBeNull()
  const group = root.findFirst((el) => el.tagName === 'FIELDSET')!
  expect(group.children[0]?.tagName).toBe('LEGEND')
  expect(group.children[0]?.textContent).toBe('Select boot target')
  expect(collectButtons(group)).toHaveLength(4)
  handle.dispose()
})

test('live feedback follows the choices in the menu and stays above the subview controls', () => {
  const { doc, root, status, handle } = mountFixture()
  const list = root.findFirst((el) => el.tagName === 'FIELDSET')!
  expect(list.nextElementSibling).toBe(status())
  for (const key of [BootKey.Three, BootKey.Four]) {
    pressKey(doc, key)
    expect(status().parentElement?.className).toBe('boot-frame')
    expect(status().nextElementSibling?.className).toBe('boot-bottombar')
    pressKey(doc, BootKey.Escape)
    expect(list.nextElementSibling).toBe(status())
  }
  handle.dispose()
})

test('Console POST offers the actual default and F2 pauses without activating any target', () => {
  let stops = 0
  const { doc, root, rows, status, handle } = mountFixture({
    defaultMode: ShellMode.Console,
    interrupt: () => stops++,
  })
  expect(root.dataset[BootDataset.State]).toBe(BootState.Post)
  expectConsoleAnnouncement(status())
  expect(allText(root)).toContain('F2 Boot menu')
  expect(rows[1]!.dataset[BootDataset.Selected]).toBe('true')
  expect(pressKey(doc, BootKey.Interrupt, { shiftKey: true }).defaultPrevented).toBe(false)
  expect(pressKey(doc, BootKey.Interrupt, { isComposing: true }).defaultPrevented).toBe(false)
  expect(stops).toBe(0)
  expect(pressKey(doc, BootKey.Interrupt).defaultPrevented).toBe(true)
  expect(root.dataset[BootDataset.State]).toBe(BootState.Menu)
  expect(doc.activeElement).toBe(rows[1]!)
  expect(collectButtons(root)).toHaveLength(4)
  expect(allText(root)).not.toContain('F2 Boot menu')
  expect(allText(status())).toBe('')
  expect(status().classList.contains('sr-only')).toBe(false)
  pressKey(doc, BootKey.Interrupt)
  expect(stops).toBe(1)
  expect(root.dataset[BootDataset.Busy]).toBeUndefined()
  handle.dispose()
})

test('a press holds POST before the click, then chooses exactly one real target', () => {
  const actions: string[] = []
  const menu = mountFixture({
    interrupt: () => actions.push('paused'),
    onBoot: async (mode) => {
      actions.push(mode)
    },
  })
  const { root, rows, handle } = menu
  rows[1]!.dispatchEvent(new FakeEvent('pointerdown'))
  expect(actions).toEqual(['paused'])
  expect(root.dataset[BootDataset.State]).toBe(BootState.Menu)
  rows[1]!.click()
  expectFrozenConsole(menu)
  rows[0]!.click()
  expect(actions).toEqual(['paused', ShellMode.Console])
  handle.dispose()
})

test('automatic Console handoff freezes the existing rows and retires F2 without a loader', () => {
  let interrupted = false
  const menu = mountFixture({
    defaultMode: ShellMode.Console,
    interrupt() {
      interrupted = true
    },
  })
  const { doc, handle, rows } = menu
  const trigger = rows.find((row) => BootDataset.Trigger in row.dataset)!
  handle.dispose()
  expectFrozenConsole(menu)
  trigger.click()
  expect(pressKey(doc, BootKey.Interrupt).defaultPrevented).toBe(false)
  expect(interrupted).toBe(false)
})

test('Desktop keeps its own POST and manual starting indicator', () => {
  const { doc, status, handle } = mountFixture({ interrupt() {} })
  try {
    expect(allText(status())).toBe('Starting Desktop...')
    pressKey(doc, BootKey.Interrupt)
    expect(allText(status())).toBe('')
    pressKey(doc, BootKey.Enter)
    expect(allText(status())).toContain('Starting Desktop...')
    expect(status().classList.contains('sr-only')).toBe(false)
    expect(status().findFirst((el) => el.classList.contains('wos-tui-loader'))).not.toBeNull()
  } finally {
    handle.dispose()
  }
})

test('the POST button keeps the browser from moving focus to the retired button', () => {
  const { doc, rows, handle } = mountFixture({ interrupt() {} })
  const trigger = rows.find((row) => BootDataset.Trigger in row.dataset)!
  const press = new FakeEvent('pointerdown')
  trigger.dispatchEvent(press)
  expect(press.defaultPrevented).toBe(true)
  expect(doc.activeElement).toBe(rows[0]!)
  handle.dispose()
})

test('moving the selection or opening diagnostics retires automatic startup', () => {
  for (const key of [BootKey.ArrowDown, BootKey.Three]) {
    let stops = 0
    const { doc, root, rows, handle } = mountFixture({ interrupt: () => stops++ })
    pressKey(doc, key)
    expect(stops).toBe(1)
    expect(root.dataset[BootDataset.State]).toBe(BootState.Menu)
    if (key === BootKey.Three) expect(root.dataset[BootDataset.View]).toBe(BootView.Diagnostics)
    else expect(doc.activeElement).toBe(rows[1]!)
    handle.dispose()
  }
})

test('handing off the automatic target leaves no firmware actions behind', () => {
  let stops = 0
  const { doc, rows, handle } = mountFixture({ interrupt: () => stops++ })
  const pause = rows.find((row) => BootDataset.Trigger in row.dataset)!
  handle.dispose()
  pause.click()
  rows[1]!.click()
  expect(pressKey(doc, BootKey.Interrupt).defaultPrevented).toBe(false)
  expect(stops).toBe(0)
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
  pressKey(doc, BootKey.ArrowDown)
  expect(doc.activeElement).toBe(rows[3]!)
  expect(rows[3]!.tabIndex).toBe(0)
  expect(rows[1]!.tabIndex).toBe(-1)

  pressKey(doc, BootKey.ArrowDown)
  expect(doc.activeElement).toBe(rows[0]!)
  pressKey(doc, BootKey.Prev)
  expect(doc.activeElement).toBe(rows[3]!)
  pressKey(doc, BootKey.Home)
  expect(doc.activeElement).toBe(rows[0]!)
  pressKey(doc, BootKey.End)
  expect(doc.activeElement).toBe(rows[3]!)

  handle.dispose()
  expect(doc.body.listenerCount('keydown')).toBe(0)
})

test('digit shortcuts activate immediately and single-flight lock blocks concurrent boots', async () => {
  const started: { mode: ShellModeValue; sessionTouched: boolean }[] = []
  const pending = Promise.withResolvers<void>()
  const menu = mountFixture({
    defaultMode: ShellMode.Desktop,
    onBoot: async (mode, context) => {
      started.push({ mode, sessionTouched: context.sessionTouched })
      await pending.promise
    },
  })

  const { doc, rows, handle } = menu
  pressKey(doc, BootKey.Two)
  expect(started).toEqual([{ mode: ShellMode.Console, sessionTouched: false }])
  expectFrozenConsole(menu)

  pressKey(doc, BootKey.One)
  pressKey(doc, BootKey.Three)
  pressKey(doc, BootKey.Four)
  pressKey(doc, BootKey.ArrowUp)
  pressKey(doc, BootKey.Enter)
  rows[0]!.click()
  expect(started).toEqual([{ mode: ShellMode.Console, sessionTouched: false }])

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

test('an expired target goes straight to Reload when the check answers immediately', async () => {
  const { doc, staleDetails, status, handle } = mountFixture({
    onBoot: () =>
      Promise.reject(new FailedLoad(new Error('Missing target'), Promise.resolve(true))),
  })
  pressKey(doc, BootKey.Enter)
  await flushMicrotasks()
  expect(staleDetails).toEqual(['Missing target'])
  expect(status().dataset[BootDataset.Error]).toBeUndefined()
  handle.dispose()
})

test('disposing the menu cancels the check even before its first deadline', async () => {
  const check = Promise.withResolvers<boolean>()
  const stopped = new AbortController()
  const load = new FailedLoad(new Error('Missing target'), check.promise, check.promise, () =>
    stopped.abort(),
  )
  const { doc, staleDetails, handle } = mountFixture({ onBoot: () => Promise.reject(load) })
  pressKey(doc, BootKey.Enter)
  await flushMicrotasks()
  handle.dispose()
  expect(stopped.signal.aborted).toBe(true)
  check.resolve(true)
  await flushMicrotasks()
  expect(staleDetails).toEqual([])
})

test('only the latest failed selection can offer Reload after a retry', async () => {
  const first = slowBootLoad('Missing target')
  const retry = slowBootLoad('Missing target')
  const attempts = [first, retry]
  const menu = mountFixture({
    onBoot: () => attempts.shift()!.fail(),
  })
  const { doc, rows, status, staleDetails, handle } = menu
  pressKey(doc, BootKey.Two)
  await flushMicrotasks()
  expect(allText(status())).toContain('Boot failed: Missing target')
  expect(status().classList.contains('sr-only')).toBe(false)
  expect(doc.activeElement).toBe(rows[1]!)
  expect(first.stop).not.toHaveBeenCalled()
  pressKey(doc, BootKey.Enter)
  expect(first.stop).toHaveBeenCalledTimes(1)
  expectFrozenConsole(menu)
  await flushMicrotasks()
  first.answer(true)
  await flushMicrotasks()
  expect(staleDetails).toEqual([])
  expect(retry.stop).not.toHaveBeenCalled()
  retry.answer(true)
  await flushMicrotasks()
  expect(staleDetails).toEqual(['Missing target'])
  handle.dispose()
})

test.each(['move', 'focus', 'diagnostics', 'reset', 'dispose', 'boot'])(
  '%s retires the slow check of a failed target',
  async (action) => {
    const check = slowBootLoad('Missing target')
    let attempts = 0
    const { doc, rows, staleDetails, handle } = mountFixture({
      onBoot: () => (++attempts === 1 ? check.fail() : Promise.resolve()),
    })
    pressKey(doc, BootKey.Enter)
    await flushMicrotasks()
    expect(check.stop).not.toHaveBeenCalled()
    if (action === 'move') pressKey(doc, BootKey.ArrowDown)
    if (action === 'focus') rows[1]!.dispatchEvent(new FakeEvent('focus'))
    if (action === 'diagnostics') pressKey(doc, BootKey.Three)
    if (action === 'reset') pressKey(doc, BootKey.Four)
    if (action === 'dispose') handle.dispose()
    if (action === 'boot') pressKey(doc, BootKey.Enter)
    expect(check.stop).toHaveBeenCalledTimes(1)
    check.answer(true)
    await flushMicrotasks()
    expect(staleDetails).toEqual([])
    handle.dispose()
  },
)

test('transient boot failure moves DEFAULT to the attempted target and keeps Diagnostics read-only', async () => {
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

test('Diagnostics can display a failure that cannot be converted to a string', async () => {
  const probes = Promise.withResolvers<DiagnosticsReport>()
  const { doc, root, status, handle } = mountFixture({ runDiagnostics: () => probes.promise })
  pressKey(doc, BootKey.Three)
  probes.reject(Object.create(null))
  await flushMicrotasks()
  expect(allText(status())).toBe('Diagnostics failed: Unknown error')
  expect(allText(root)).toContain('v0.0.207 · ABI 8')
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
  expect(root.findFirst((el) => el.attributes.get('aria-label') === 'Diagnostics')).not.toBeNull()
  expect(allText(root)).not.toContain('WAFFLE OS FIRMWARE')
  expect(allText(root)).toContain('v0.0.207 · ABI 8')
  expect(allText(root)).toContain('Running read-only probes...')
  expect(root.findFirst((el) => el.classList.contains('wos-tui-loader'))).not.toBeNull()
  expect(runs).toHaveLength(1)

  const copyBtn = root.findFirst((el) => el.dataset[BootDataset.Action] === DiagnosticsAction.Copy)!
  const backBtn = root.findFirst((el) => el.dataset[BootDataset.Action] === DiagnosticsAction.Back)!
  expect(Reflect.get(copyBtn, 'disabled')).toBe(true)
  expect(doc.activeElement).toBe(backBtn)

  // Digit keys 1-4 are completely disabled inside Diagnostics.
  expect(pressKey(doc, BootKey.One).defaultPrevented).toBe(false)
  expect(pressKey(doc, BootKey.Two).defaultPrevented).toBe(false)
  expect(pressKey(doc, BootKey.Three).defaultPrevented).toBe(false)
  expect(pressKey(doc, BootKey.Four).defaultPrevented).toBe(false)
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
  expect(root.findFirst((el) => el.tagName === 'H2')?.textContent).toBe(ProbeGroup.Capabilities)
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
