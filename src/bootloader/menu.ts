import { ShellMode, type ShellModeValue } from '../wm/core'
import {
  BootDataset,
  BootKey,
  BootState,
  BootTarget,
  type BootMenuHandle,
  type BootMenuOptions,
  type BootTargetValue,
  type FirmwareInfo,
} from './contract'

interface TargetEntry {
  readonly target: BootTargetValue
  readonly mode: ShellModeValue
  readonly shortcut: string
  readonly label: string
  readonly startingText: string
}

const TARGETS: readonly TargetEntry[] = [
  {
    target: BootTarget.Desktop,
    mode: ShellMode.Desktop,
    shortcut: BootKey.One,
    label: 'Boot Desktop (GUI)',
    startingText: 'Starting Desktop...',
  },
  {
    target: BootTarget.Console,
    mode: ShellMode.Console,
    shortcut: BootKey.Two,
    label: 'Boot Console (/dev/console)',
    startingText: 'Starting /dev/console...',
  },
]

const HINTS: readonly (readonly [key: string, label: string])[] = [
  ['[↑↓/jk]', 'Move'],
  ['[1-2]', 'Jump'],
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
  if (key === BootKey.Enter || key === BootKey.Space) {
    return { kind: MenuActionKind.Activate, index: selected }
  }
  return null
}

function formatFirmwareMeta(firmware: FirmwareInfo): string {
  return `v${firmware.runtimeVersion} · ABI ${firmware.hostInterface}`
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function buildHeader(doc: Document, firmware: FirmwareInfo): HTMLElement {
  const head = element(doc, 'div', 'boot-head')
  const cornerLeft = element(doc, 'span', 'boot-corner-l')
  cornerLeft.setAttribute('aria-hidden', 'true')
  const title = element(doc, 'span', 'boot-title', 'WAFFLE OS FIRMWARE')
  const rule = element(doc, 'span', 'boot-rule')
  rule.setAttribute('aria-hidden', 'true')
  const meta = element(doc, 'span', 'boot-meta', formatFirmwareMeta(firmware))
  const cornerRight = element(doc, 'span', 'boot-corner-r')
  cornerRight.setAttribute('aria-hidden', 'true')
  head.append(cornerLeft, title, rule, meta, cornerRight)
  return head
}

function buildFooter(doc: Document): HTMLElement {
  const foot = element(doc, 'div', 'boot-foot')
  const hints = element(doc, 'div', 'boot-hints')
  for (const [keycap, label] of HINTS) {
    const item = element(doc, 'span', 'boot-hint')
    item.append(element(doc, 'span', 'boot-cap', keycap), element(doc, 'span', undefined, label))
    hints.append(item)
  }
  const touchHint = element(doc, 'p', 'boot-touch-hint', 'Tap a target above to boot.')
  foot.append(hints, touchHint)
  return foot
}

interface TargetRow {
  readonly entry: TargetEntry
  readonly button: HTMLButtonElement
  readonly gutter: HTMLSpanElement
}

function buildTargetRow(doc: Document, entry: TargetEntry, isDefault: boolean): TargetRow {
  const button = element(doc, 'button', 'boot-row')
  button.type = 'button'
  button.dataset[BootDataset.Target] = entry.target
  const gutter = element(doc, 'span', 'boot-gutter', '')
  gutter.setAttribute('aria-hidden', 'true')
  const cap = element(doc, 'span', 'boot-cap', `[${entry.shortcut}]`)
  const label = element(doc, 'span', 'boot-label', entry.label)
  const tag = element(doc, 'span', 'boot-tag', isDefault ? '[DEFAULT]' : '')
  button.append(gutter, cap, label, tag)
  return { entry, button, gutter }
}

function defaultTargetIndex(mode: ShellModeValue): number {
  const found = TARGETS.findIndex((entry) => entry.mode === mode)
  return found >= 0 ? found : 0
}

/** Mount the character-grid firmware boot menu onto `#bootloader`. */
export function mountBootMenu(options: BootMenuOptions): BootMenuHandle {
  const { root, defaultMode, firmware, onBoot } = options
  const doc = root.ownerDocument
  const controller = new AbortController()
  const { signal } = controller

  const frame = element(doc, 'div', 'boot-frame')
  const body = element(doc, 'div', 'boot-body')
  const mobileMeta = element(doc, 'p', 'boot-kicker boot-meta-mobile', formatFirmwareMeta(firmware))
  const heading = element(doc, 'p', 'boot-section', 'SELECT BOOT TARGET')
  const list = element(doc, 'div', 'boot-list')
  list.setAttribute('role', 'group')
  list.setAttribute('aria-label', 'Boot targets')

  const rows = TARGETS.map((entry) => buildTargetRow(doc, entry, entry.mode === defaultMode))
  for (const row of rows) list.append(row.button)

  const caption = element(doc, 'p', 'boot-caption', 'Default mode is saved in local site storage.')
  const status = element(doc, 'p', 'boot-status', '')
  status.setAttribute('aria-live', 'polite')

  body.append(mobileMeta, heading, list, caption, status)
  frame.append(buildHeader(doc, firmware), body, buildFooter(doc))

  root.hidden = false
  root.dataset[BootDataset.State] = BootState.Menu
  root.dataset[BootDataset.Visible] = '1'
  delete root.dataset[BootDataset.Busy]
  root.replaceChildren()
  root.append(frame)

  let selected = defaultTargetIndex(defaultMode)
  let booting = false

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
    if (booting || signal.aborted) return
    const target = rows[index]
    if (!target) return
    selected = index
    syncSelection(false)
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
        if (booting || selected === index) return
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

  syncSelection(true)

  return {
    dispose() {
      controller.abort()
    },
  }
}
