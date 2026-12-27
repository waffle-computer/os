import { Remedy, type State } from '../session/state'
import { ShellMode, type ShellModeValue } from '../wm/contract'
import {
  BootDataset,
  BootKey,
  BootState,
  BootTarget,
  BootView,
  bootFailure,
  errorText,
  formatFirmwareMeta,
  type BootMenuHandle,
  type BootMenuOptions,
  type BootSession,
  type BootViewValue,
} from './contract'
import { runDiagnostics as defaultRunDiagnostics } from './diagnostics'
import { createDiagnosticsView, type DiagnosticsViewHandle } from './diagnostics-view'
import { PostResetCloseError } from './reset'
import { createResetView, type ResetViewHandle } from './reset-view'
import {
  AlertTone,
  BadgeTone,
  CardMode,
  createActionButton,
  createActionListItem,
  createAlertBanner,
  createBadge,
  createBlockLoader,
  createCard,
  type ActionListItemElements,
} from './wos'

interface BootTargetEntry {
  readonly target: typeof BootTarget.Desktop | typeof BootTarget.Console
  readonly mode: ShellModeValue
  readonly shortcut: string
  readonly label: string
  readonly startingText: string
}

interface DiagnosticsTargetEntry {
  readonly target: typeof BootTarget.Diagnostics
  readonly shortcut: string
  readonly label: string
  readonly metaTag: string
}

interface ResetTargetEntry {
  readonly target: typeof BootTarget.Reset
  readonly shortcut: string
  readonly label: string
  readonly metaTag: string
}

type SubViewTargetEntry = DiagnosticsTargetEntry | ResetTargetEntry
type TargetEntry = BootTargetEntry | SubViewTargetEntry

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
  {
    target: BootTarget.Diagnostics,
    shortcut: BootKey.Three,
    label: 'Diagnostics',
    metaTag: 'READ-ONLY',
  },
  {
    target: BootTarget.Reset,
    shortcut: BootKey.Four,
    label: 'Reset workspace',
    metaTag: '/HOME/USER',
  },
]

const SESSION_RELEASED_NOTE = 'The previous session ended.'

function isBootTarget(entry: TargetEntry): entry is BootTargetEntry {
  return entry.target === BootTarget.Desktop || entry.target === BootTarget.Console
}

function isActivationKey(key: string): boolean {
  return key === BootKey.Enter || key === BootKey.Space
}

const HINTS: readonly (readonly [hotkey: string, label: string])[] = [
  ['↑↓/JK', 'Move'],
  ['1-4', 'Jump'],
  ['ENTER', 'Select'],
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
  if (key === BootKey.Four && count > 3) {
    return { kind: MenuActionKind.Activate, index: 3 }
  }
  if (key === BootKey.Enter || key === BootKey.Space) {
    return { kind: MenuActionKind.Activate, index: selected }
  }
  return null
}

interface TargetRow {
  readonly entry: TargetEntry
  readonly item: ActionListItemElements
}

function buildTargetRow(doc: Document, entry: TargetEntry): TargetRow {
  const item = createActionListItem(doc, {
    icon: entry.shortcut,
    label: entry.label,
  })
  item.button.dataset[BootDataset.Target] = entry.target
  return { entry, item }
}

function buildTopBar(doc: Document, metaText: string): HTMLElement {
  const bar = doc.createElement('div')
  bar.className = 'boot-topbar'
  const title = doc.createElement('span')
  title.className = 'boot-title'
  title.textContent = 'WAFFLE OS FIRMWARE'
  const badge = createBadge(doc, metaText, BadgeTone.Neutral)
  badge.classList.add('boot-meta-desktop')
  bar.append(title, badge)
  return bar
}

function buildBottomBar(doc: Document): HTMLElement {
  const bar = doc.createElement('div')
  bar.className = 'boot-bottombar'
  for (const [hotkey, label] of HINTS) {
    const button = createActionButton(doc, { hotkey, label, interactive: false })
    button.classList.add('boot-hints')
    bar.append(button)
  }
  const touchHint = doc.createElement('p')
  touchHint.className = 'boot-touch-hint'
  touchHint.textContent = 'Tap a target to select it.'
  bar.append(touchHint)
  return bar
}

function defaultTargetIndex(mode: ShellModeValue): number {
  const found = TARGETS.findIndex((entry) => isBootTarget(entry) && entry.mode === mode)
  return found >= 0 ? found : 0
}

function targetIndexOf(target: SubViewTargetEntry['target']): number {
  return TARGETS.findIndex((entry) => entry.target === target)
}

/** Mount the full-screen WOS character-grid firmware boot menu onto `#bootloader`. */
export function mountBootMenu(options: BootMenuOptions): BootMenuHandle {
  const { root, defaultMode, firmware, onBoot, onStaleLoad, loadSession, observeLoad, clipboard } =
    options
  const runDiag = options.runDiagnostics ?? defaultRunDiagnostics
  const doc = root.ownerDocument
  const controller = new AbortController()
  const { signal } = controller
  const failure = bootFailure(signal, onStaleLoad)

  const metaText = formatFirmwareMeta(firmware)
  const mobileMeta = doc.createElement('div')
  mobileMeta.className = 'boot-meta-mobile'
  mobileMeta.append(createBadge(doc, metaText, BadgeTone.Neutral))

  const list = doc.createElement('div')
  list.className = 'boot-list'
  list.setAttribute('role', 'group')
  list.setAttribute('aria-label', 'Boot targets')

  const rows = TARGETS.map((entry) => buildTargetRow(doc, entry))
  for (const row of rows) list.append(row.item.button)

  const targetCard = createCard(doc, {
    title: 'SELECT BOOT TARGET',
    mode: CardMode.Left,
    children: list,
  })

  const caption = doc.createElement('p')
  caption.className = 'boot-caption'
  const instructions = 'Select a default boot target.'
  caption.textContent = instructions

  const status = doc.createElement('div')
  status.className = 'boot-status'
  status.setAttribute('aria-live', 'polite')

  const inner = doc.createElement('div')
  inner.className = 'boot-main-inner'
  inner.append(mobileMeta, targetCard.root, caption, status)

  const main = doc.createElement('div')
  main.className = 'boot-main'
  main.append(inner)

  const rootFrame = doc.createElement('div')
  rootFrame.className = 'boot-frame'
  const bottom = buildBottomBar(doc)
  rootFrame.append(buildTopBar(doc, metaText), main, bottom)

  let view: BootViewValue = BootView.Root
  let diagnosticsView: DiagnosticsViewHandle | null = null
  let resetView: ResetViewHandle | null = null
  let sessionTouched = false
  let touchedSession: BootSession | null = null
  let effectiveDefault = defaultMode
  let selected = defaultTargetIndex(defaultMode)
  let interrupt = options.interrupt
  let booting = false
  let loaderAbort: AbortController | null = null
  let releaseCleanup: (() => void) | null = null

  function clearReleaseWatch(): void {
    releaseCleanup?.()
    releaseCleanup = null
  }

  function stopLoader(): void {
    loaderAbort?.abort()
    loaderAbort = null
  }

  function disposeSubViews(): void {
    diagnosticsView?.dispose()
    diagnosticsView = null
    resetView?.dispose()
    resetView = null
  }

  function syncDefaultBadges(): void {
    for (const row of rows) {
      row.item.metaEl.replaceChildren()
      if (!isBootTarget(row.entry)) {
        row.item.metaEl.append(createBadge(doc, row.entry.metaTag, BadgeTone.Neutral))
        continue
      }
      if (row.entry.mode === effectiveDefault) {
        row.item.metaEl.append(createBadge(doc, 'DEFAULT', BadgeTone.Accent))
      }
    }
  }

  function select(target: number, focusRow: boolean): void {
    if (target !== selected) failure.clear()
    if (target !== selected && status.dataset[BootDataset.Error]) {
      delete status.dataset[BootDataset.Error]
      status.replaceChildren()
    }
    selected = target
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!
      const active = index === selected
      row.item.button.tabIndex = active ? 0 : -1
      row.item.iconEl.textContent = active ? '▸' : row.entry.shortcut
      if (active) row.item.button.dataset[BootDataset.Selected] = 'true'
      else delete row.item.button.dataset[BootDataset.Selected]
    }
    if (focusRow) rows[selected]?.item.button.focus()
  }

  function showRoot(focusIndex: number): void {
    disposeSubViews()
    view = BootView.Root
    root.hidden = false
    root.dataset[BootDataset.State] = interrupt ? BootState.Post : BootState.Menu
    root.dataset[BootDataset.View] = BootView.Root
    delete root.dataset[BootDataset.Busy]
    root.replaceChildren()
    root.append(rootFrame)
    select(focusIndex, !interrupt)
  }

  function pause(): void {
    if (!interrupt || signal.aborted) return
    const stop = interrupt
    interrupt = undefined
    stop()
    if (signal.aborted) return
    root.dataset[BootDataset.State] = BootState.Menu
    caption.textContent = instructions
    pauseButton?.remove()
  }

  function choose(event: Event): void {
    if (!interrupt || signal.aborted) return
    // A pointer's default focus transfer would blur the row after its trigger disappears.
    event.preventDefault()
    pause()
    select(selected, true)
  }

  const pauseButton =
    interrupt &&
    createActionButton(doc, {
      hotkey: BootKey.Interrupt,
      label: 'Boot menu',
    })
  if (pauseButton) {
    pauseButton.dataset[BootDataset.Trigger] = ''
    pauseButton.addEventListener('click', choose, { signal })
    pauseButton.addEventListener('pointerdown', choose, { signal })
    bottom.prepend(pauseButton)
    const entry = rows[selected]!.entry
    if (isBootTarget(entry)) caption.textContent = entry.startingText
    list.addEventListener('pointerdown', pause, { signal })
  }

  function openDiagnostics(): void {
    if (booting || signal.aborted) return
    clearReleaseWatch()
    stopLoader()
    disposeSubViews()
    view = BootView.Diagnostics
    root.dataset[BootDataset.View] = BootView.Diagnostics
    const diagIndex = targetIndexOf(BootTarget.Diagnostics)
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

  function restoreAfterBootFailure(mode: ShellModeValue, error: unknown): void {
    if (signal.aborted) return
    if (!(error instanceof PostResetCloseError)) {
      effectiveDefault = mode
      syncDefaultBadges()
    }
    setBusy(false)
  }

  async function bootFromReset(mode: ShellModeValue): Promise<void> {
    if (booting || signal.aborted) return
    booting = true
    root.dataset[BootDataset.Busy] = 'true'
    try {
      await onBoot(mode, { sessionTouched: true, session: touchedSession })
    } catch (error) {
      restoreAfterBootFailure(mode, error)
      throw error
    }
  }

  function openReset(): void {
    if (booting || signal.aborted) return
    clearReleaseWatch()
    stopLoader()
    disposeSubViews()
    view = BootView.Reset
    root.dataset[BootDataset.View] = BootView.Reset
    const resetIndex = targetIndexOf(BootTarget.Reset)
    const subView = createResetView({
      doc,
      firmware,
      signal,
      loadSession,
      observeLoad,
      onSessionTouched: (session) => {
        sessionTouched = true
        if (session) touchedSession = session
      },
      onStaleLoad,
      onBoot: bootFromReset,
      onBack: () => {
        if (signal.aborted) return
        showRoot(resetIndex >= 0 ? resetIndex : selected)
      },
    })
    resetView = subView
    root.replaceChildren()
    root.append(subView.frame)
    subView.focusInitial()
  }

  function setBusy(busy: boolean): void {
    booting = busy
    for (const row of rows) row.item.button.disabled = busy
    if (busy) root.dataset[BootDataset.Busy] = 'true'
    else delete root.dataset[BootDataset.Busy]
  }

  function renderNotice(message: string): void {
    stopLoader()
    delete status.dataset[BootDataset.Error]
    status.replaceChildren()
    status.append(createAlertBanner(doc, message, AlertTone.Warn))
  }

  function unlockAfterRelease(releasedState: State): void {
    clearReleaseWatch()
    setBusy(false)
    const trimmed = releasedState.message?.trim()
    renderNotice(trimmed && trimmed.length > 0 ? trimmed : SESSION_RELEASED_NOTE)
    rows[selected]?.item.button.focus()
  }

  function lockRootForUnavailable(failedState: State): void {
    clearReleaseWatch()
    const watched = touchedSession
    const live = watched?.state ?? failedState
    if (live.remedy !== Remedy.Unavailable) {
      unlockAfterRelease(live)
      return
    }
    setBusy(true)
    renderNotice(new PostResetCloseError(live).message)
    if (!watched) return
    const onRelease = (nextState: State) => {
      if (signal.aborted || nextState.remedy === Remedy.Unavailable) return
      unlockAfterRelease(nextState)
    }
    watched.onChange = onRelease
    releaseCleanup = () => {
      if (watched.onChange === onRelease) watched.onChange = undefined
    }
  }

  function renderStarting(text: string): void {
    stopLoader()
    loaderAbort = new AbortController()
    const row = doc.createElement('span')
    row.className = 'boot-status-row'
    const label = doc.createElement('span')
    label.textContent = text
    row.append(createBlockLoader(doc, loaderAbort.signal), label)
    delete status.dataset[BootDataset.Error]
    status.replaceChildren()
    status.append(row)
  }

  function renderError(mode: ShellModeValue, error: unknown): void {
    if (error instanceof PostResetCloseError && error.unavailable) {
      lockRootForUnavailable(error.sessionState)
      return
    }
    restoreAfterBootFailure(mode, error)
    stopLoader()
    status.dataset[BootDataset.Error] = 'true'
    status.replaceChildren()
    status.append(createAlertBanner(doc, `Boot failed: ${errorText(error)}`, AlertTone.Error))
    rows[selected]?.item.button.focus()
  }

  async function activate(index: number): Promise<void> {
    if (booting || signal.aborted || view !== BootView.Root) return
    const target = rows[index]
    if (!target) return
    pause()
    select(index, false)
    const { entry } = target
    if (entry.target === BootTarget.Diagnostics) {
      openDiagnostics()
      return
    }
    if (entry.target === BootTarget.Reset) {
      openReset()
      return
    }
    failure.clear()
    setBusy(true)
    renderStarting(entry.startingText)
    try {
      await onBoot(entry.mode, { sessionTouched, session: touchedSession })
    } catch (cause) {
      await failure.report(cause, (error) => renderError(entry.mode, error))
    }
  }

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    row.item.button.addEventListener(
      'focus',
      () => {
        if (booting || view !== BootView.Root) return
        pause()
        if (selected === index) return
        select(index, false)
      },
      { signal },
    )
    row.item.button.addEventListener(
      'click',
      () => {
        void activate(index)
      },
      { signal },
    )
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (event.repeat && isActivationKey(event.key)) {
      event.preventDefault()
      return
    }
    if (booting || isModified(event)) return
    if (interrupt && event.key === BootKey.Interrupt && !event.shiftKey) return choose(event)
    if (event.target === pauseButton) return
    if (view === BootView.Diagnostics) {
      if (diagnosticsView?.handleKey(event.key)) event.preventDefault()
      return
    }
    if (view === BootView.Reset) {
      if (resetView?.handleKey(event.key)) event.preventDefault()
      return
    }
    const action = resolveMenuKey(event.key, selected, rows.length)
    if (!action) return
    event.preventDefault()
    pause()
    if (action.kind === MenuActionKind.Move) {
      select(action.index, true)
      return
    }
    if (event.repeat) return
    void activate(action.index)
  }

  doc.addEventListener('keydown', handleKeyDown, { capture: true, signal })

  syncDefaultBadges()
  showRoot(selected)

  return {
    dispose() {
      clearReleaseWatch()
      disposeSubViews()
      stopLoader()
      controller.abort()
    },
  }
}
