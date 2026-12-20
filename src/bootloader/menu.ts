import { ShellMode, type ShellModeValue } from '../wm/core'
import {
  BootDataset,
  BootKey,
  BootState,
  BootTarget,
  BootView,
  type BootMenuHandle,
  type BootMenuOptions,
  type BootViewValue,
  type FirmwareInfo,
} from './contract'
import { runDiagnostics as defaultRunDiagnostics } from './diagnostics'
import { createDiagnosticsView, type DiagnosticsViewHandle } from './diagnostics-view'
import { buildFrameHeader, element, errorText } from './dom'

interface BootTargetEntry {
  readonly kind: 'boot'
  readonly target: typeof BootTarget.Desktop | typeof BootTarget.Console
  readonly mode: ShellModeValue
  readonly shortcut: string
  readonly label: string
  readonly startingText: string
}

interface DiagnosticsTargetEntry {
  readonly kind: 'diagnostics'
  readonly target: typeof BootTarget.Diagnostics
  readonly shortcut: string
  readonly label: string
  readonly metaTag: string
}

type TargetEntry = BootTargetEntry | DiagnosticsTargetEntry

const TARGETS: readonly TargetEntry[] = [
  {
    kind: 'boot',
    target: BootTarget.Desktop,
    mode: ShellMode.Desktop,
    shortcut: BootKey.One,
    label: 'Boot Desktop (GUI)',
    startingText: 'Starting Desktop...',
  },
  {
    kind: 'boot',
    target: BootTarget.Console,
    mode: ShellMode.Console,
    shortcut: BootKey.Two,
    label: 'Boot Console (/dev/console)',
    startingText: 'Starting /dev/console...',
  },
  {
    kind: 'diagnostics',
    target: BootTarget.Diagnostics,
    shortcut: BootKey.Three,
    label: 'Diagnostics',
    metaTag: 'READ-ONLY',
  },
]

const HINTS: readonly (readonly [key: string, label: string])[] = [
  ['[↑↓/jk]', 'Move'],
  ['[1-3]', 'Jump'],
  ['[Enter]', 'Select'],
]

export const MenuActionKind = {
  Move: 'move',
  Activate: 'activate',
} as const

export type MenuKeyAction =
  | { readonly kind: typeof MenuActionKind.Move; readonly index: number }
  | { readonly kind: typeof MenuActionKind.Activate; readonly index: number }

function isModified(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey || event.altKey || event.isComposing
}

/** Pure keyboard reducer for root boot target navigation and direct jump keys. */
export function resolveMenuKey(key: string, selected: number, count: number): MenuKeyAction | null {
  if (count <= 0) return null
  if (key === BootKey.ArrowUp || key === BootKey.Prev) {
    return { kind: MenuActionKind.Move, index: (selected - 1 + count) % count }
  }
  if (key === BootKey.ArrowDown || key === BootKey.Next) {
    return { kind: MenuActionKind.Move, index: (selected + 1) % count }
  }
  if (key === BootKey.Home) {
    return { kind: MenuActionKind.Move, index: 0 }
  }
  if (key === BootKey.End) {
    return { kind: MenuActionKind.Move, index: count - 1 }
  }
  if (key === BootKey.One) {
    return { kind: MenuActionKind.Activate, index: 0 }
  }
  if (key === BootKey.Two && count > 1) {
    return { kind: MenuActionKind.Activate, index: 1 }
  }
  if (key === BootKey.Three && count > 2) {
    return { kind: MenuActionKind.Activate, index: 2 }
  }
  if (key === BootKey.Enter || key === BootKey.Space) {
    return { kind: MenuActionKind.Activate, index: selected }
  }
  return null
}

function formatFirmwareMeta(firmware: FirmwareInfo): string {
  return `v${firmware.runtimeVersion} · ABI ${firmware.hostInterface}`
}

function buildFooter(doc: Document): HTMLElement {
  const foot = element(doc, 'div', 'boot-foot')
  const hints = element(doc, 'div', 'boot-hints')
  for (const [keycap, label] of HINTS) {
    const item = element(doc, 'span', 'boot-hint')
    item.append(element(doc, 'span', 'boot-cap', keycap), element(doc, 'span', undefined, label))
    hints.append(item)
  }
  const touchHint = element(doc, 'p', 'boot-touch-hint', 'Tap an option above.')
  foot.append(hints, touchHint)
  return foot
}

interface TargetRow {
  readonly entry: TargetEntry
  readonly button: HTMLButtonElement
  readonly gutter: HTMLSpanElement
}

function tagForEntry(entry: TargetEntry, defaultMode: ShellModeValue): string {
  if (entry.kind === 'diagnostics') return entry.metaTag
  return entry.mode === defaultMode ? '[DEFAULT]' : ''
}

function buildTargetRow(doc: Document, entry: TargetEntry, defaultMode: ShellModeValue): TargetRow {
  const button = element(doc, 'button', 'boot-row')
  button.type = 'button'
  button.dataset[BootDataset.Target] = entry.target
  const gutter = element(doc, 'span', 'boot-gutter', '')
  gutter.setAttribute('aria-hidden', 'true')
  const cap = element(doc, 'span', 'boot-cap', `[${entry.shortcut}]`)
  const label = element(doc, 'span', 'boot-label', entry.label)
  const tag = element(doc, 'span', 'boot-tag', tagForEntry(entry, defaultMode))
  button.append(gutter, cap, label, tag)
  return { entry, button, gutter }
}

function defaultTargetIndex(mode: ShellModeValue): number {
  const found = TARGETS.findIndex((entry) => entry.kind === 'boot' && entry.mode === mode)
  return found >= 0 ? found : 0
}

function diagnosticsTargetIndex(): number {
  return TARGETS.findIndex((entry) => entry.kind === 'diagnostics')
}

/** Mount the character-grid firmware boot menu onto `#bootloader`. */
export function mountBootMenu(options: BootMenuOptions): BootMenuHandle {
  const { root, defaultMode, firmware, onBoot, clipboard } = options
  const runDiag = options.runDiagnostics ?? defaultRunDiagnostics
  const doc = root.ownerDocument
  const controller = new AbortController()
  const { signal } = controller

  const rootFrame = element(doc, 'div', 'boot-frame')
  const body = element(doc, 'div', 'boot-body')
  const mobileMeta = element(doc, 'p', 'boot-kicker boot-meta-mobile', formatFirmwareMeta(firmware))
  const heading = element(doc, 'p', 'boot-section', 'SELECT BOOT TARGET')
  const list = element(doc, 'div', 'boot-list')
  list.setAttribute('role', 'group')
  list.setAttribute('aria-label', 'Boot targets')

  const rows = TARGETS.map((entry) => buildTargetRow(doc, entry, defaultMode))
  for (const row of rows) list.append(row.button)

  const caption = element(doc, 'p', 'boot-caption', 'Default mode is saved in local site storage.')
  const status = element(doc, 'p', 'boot-status', '')
  status.setAttribute('aria-live', 'polite')

  body.append(mobileMeta, heading, list, caption, status)
  rootFrame.append(
    buildFrameHeader(doc, 'WAFFLE OS FIRMWARE', formatFirmwareMeta(firmware)),
    body,
    buildFooter(doc),
  )

  let view: BootViewValue = BootView.Root
  let diagnosticsView: DiagnosticsViewHandle | null = null
  let selected = defaultTargetIndex(defaultMode)
  let booting = false

  function showRoot(focusIndex: number): void {
    diagnosticsView?.dispose()
    diagnosticsView = null
    view = BootView.Root
    selected = focusIndex
    root.hidden = false
    root.dataset[BootDataset.State] = BootState.Menu
    root.dataset[BootDataset.View] = BootView.Root
    root.dataset[BootDataset.Visible] = '1'
    delete root.dataset[BootDataset.Busy]
    root.replaceChildren()
    root.append(rootFrame)
    syncSelection(true)
  }

  function openDiagnostics(): void {
    if (booting || signal.aborted) return
    diagnosticsView?.dispose()
    view = BootView.Diagnostics
    root.dataset[BootDataset.View] = BootView.Diagnostics
    const diagIndex = diagnosticsTargetIndex()
    const subView = createDiagnosticsView({
      doc,
      firmware,
      signal,
      runDiagnostics: runDiag,
      clipboard,
      onBack: () => {
        if (signal.aborted) return
        showRoot(diagIndex >= 0 ? diagIndex : selected)
      },
    })
    diagnosticsView = subView
    root.replaceChildren()
    root.append(subView.frame)
    subView.focusInitial()
  }

  function syncSelection(focusRow: boolean): void {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!
      const active = index === selected
      row.button.tabIndex = active ? 0 : -1
      row.gutter.textContent = active ? '▸' : ''
      if (active) row.button.dataset[BootDataset.Selected] = 'true'
      else delete row.button.dataset[BootDataset.Selected]
    }
    if (focusRow) rows[selected]?.button.focus()
  }

  function setBusy(busy: boolean): void {
    booting = busy
    for (const row of rows) row.button.disabled = busy
    if (busy) root.dataset[BootDataset.Busy] = 'true'
    else delete root.dataset[BootDataset.Busy]
  }

  async function activate(index: number): Promise<void> {
    if (booting || signal.aborted || view !== BootView.Root) return
    const target = rows[index]
    if (!target) return
    selected = index
    syncSelection(false)
    if (target.entry.kind === 'diagnostics') {
      openDiagnostics()
      return
    }
    setBusy(true)
    delete status.dataset[BootDataset.Error]
    status.textContent = target.entry.startingText
    try {
      await onBoot(target.entry.mode)
    } catch (error) {
      if (signal.aborted) return
      setBusy(false)
      status.dataset[BootDataset.Error] = 'true'
      status.textContent = `Boot failed: ${errorText(error)}`
      rows[selected]?.button.focus()
    }
  }

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    row.button.addEventListener(
      'focus',
      () => {
        if (booting || view !== BootView.Root || selected === index) return
        selected = index
        syncSelection(false)
      },
      { signal },
    )
    row.button.addEventListener(
      'click',
      () => {
        void activate(index)
      },
      { signal },
    )
  }

  doc.addEventListener(
    'keydown',
    (event) => {
      if (booting || isModified(event)) return
      if (view === BootView.Diagnostics) {
        if (diagnosticsView?.handleKey(event.key)) event.preventDefault()
        return
      }
      const action = resolveMenuKey(event.key, selected, rows.length)
      if (!action) return
      event.preventDefault()
      if (action.kind === MenuActionKind.Move) {
        selected = action.index
        syncSelection(true)
        return
      }
      void activate(action.index)
    },
    { signal },
  )

  showRoot(selected)

  return {
    dispose() {
      diagnosticsView?.dispose()
      diagnosticsView = null
      controller.abort()
    },
  }
}
