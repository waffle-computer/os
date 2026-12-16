import { CompositorHost, type ClipboardExportResult } from '../compositor/host'
import type { ManagedTerminalPort, Session } from '../session/session'
import { HaltReason, Phase, type State } from '../session/state'
import { checkContext, describe } from '../session/storage'
import { openTerminal, type View } from '../terminal/terminal'
import { LayerKind, type LayoutModeValue } from '../wm'
import { accessory } from './accessory'
import { ConfirmBar, summarizeHeldPaths } from './confirm-bar'
import { fitViewport } from './viewport'
import { WmShell, type TerminalWindowOptions } from './wm-shell'

const PRIMARY_TERMINAL_ID = 'terminal-1'
const PRIMARY_TERMINAL_TITLE = 'tty1'
const TITLE_BASE = 'Waffle OS'
const POWER_OFF_MODE = 'poweroff'
const Key = { Enter: '\r', Take: 't', Retry: 'r' } as const
const ConfirmId = {
  Reset: 'reset-home',
  Clean: 'pkg-clean',
  RetryReset: 'retry-reset',
  Release: 'release-workspace',
  Halted: 'halted',
  Busy: 'busy',
  Error: 'error',
} as const

const stage = document.querySelector<HTMLElement>('#desktop-stage')!
const container = document.querySelector<HTMLElement>('#terminal')!
const mainRoot = document.querySelector<HTMLElement>('main')!
const statusLive = document.querySelector<HTMLElement>('[role="status"]')!
const decoder = new TextDecoder()

interface ManagedTerminal {
  readonly id: string
  readonly view: View
  readonly mount: HTMLElement
  readonly primary: boolean
  port?: ManagedTerminalPort
  readonly lifecycle?: { disposed: boolean }
}

interface DesktopController {
  visibleLines(): readonly string[]
  setLayout(mode: LayoutModeValue): void
  openTerminal(): Promise<string | null>
  exportClipboard(write?: (text: string) => Promise<void>): Promise<ClipboardExportResult>
  importClipboard(text: string | null): void
  snapshot(): {
    readonly layout: LayoutModeValue
    readonly focusedId: string | null
    readonly windowIds: readonly string[]
    readonly cursorCss: string | null
    readonly cursorHotspot: { readonly x: number; readonly y: number } | null
    readonly imeEnabled: boolean
    readonly popupCount: number
    readonly waylandSurfaces: number
    readonly gpuBindings: number
  }
}

let activeController: DesktopController | undefined

export const visibleLines = () => activeController?.visibleLines() ?? []
export const setLayoutMode = (mode: LayoutModeValue) => activeController?.setLayout(mode)
export const openNewTerminal = () => activeController?.openTerminal() ?? Promise.resolve(null)
export const exportClipboard = (write?: (text: string) => Promise<void>) =>
  activeController?.exportClipboard(write) ??
  Promise.resolve({ ok: false, error: 'Desktop unavailable' })
export const importClipboard = (text: string | null) => activeController?.importClipboard(text)
export const desktopSnapshot = () => activeController?.snapshot()

type Listener = (key: string) => void

function primaryWindow(mount: HTMLElement): TerminalWindowOptions {
  return { id: PRIMARY_TERMINAL_ID, title: PRIMARY_TERMINAL_TITLE, mount, backdrop: true }
}

function announceStatus(summary: string, titleSuffix?: string): void {
  statusLive.textContent = summary
  document.title = titleSuffix ? `${TITLE_BASE} · ${titleSuffix}` : TITLE_BASE
}

export async function desktop() {
  let session: Session | undefined
  let input: Listener | undefined
  let compositor: CompositorHost | undefined
  let nextTerminalNumber = 2
  const terminals = new Map<string, ManagedTerminal>()

  const focusedTerminalView = (): View | undefined => {
    const focusedId = wmShell.engine.focusedId
    if (focusedId) {
      const entry = terminals.get(focusedId)
      if (entry) return entry.view
    }
    return terminals.get(PRIMARY_TERMINAL_ID)?.view
  }

  /** Puts DOM focus back on the window the WM has focused, terminal or Wayland client. */
  const restoreDomFocus = (focusedId: string) => {
    const term = terminals.get(focusedId)
    if (term) {
      term.view.focus()
      return
    }
    compositor?.restoreWindowDomFocus(focusedId)
  }

  const confirmBar = new ConfirmBar(
    mainRoot,
    {
      open: (layerId) => wmShell.openConfirmLayer(layerId),
      close: (layerId) => wmShell.closeConfirmLayer(layerId),
    },
    () => {
      const focusedId = wmShell.engine.focusedId
      if (focusedId !== null) restoreDomFocus(focusedId)
    },
  )

  let controlChanged = (_armed: boolean) => {}

  const report = (error: unknown) => {
    focusedTerminalView()?.notice(describe(error))
  }

  const primaryView = await openTerminal(container, {
    resize: (cols, rows) => session?.resize(cols, rows),
    attached: () => session?.state.phase === Phase.Ready && session.attached,
    writeInput: (bytes) => session!.writeInput(bytes),
    idleInput: (bytes) => {
      if (bytes.length !== 1) return
      const key = decoder.decode(bytes).toLowerCase()
      input?.(key)
    },
    controlChanged: (armed) => controlChanged(armed),
    report,
  })

  const primaryTerm: ManagedTerminal = {
    id: PRIMARY_TERMINAL_ID,
    view: primaryView,
    mount: container,
    primary: true,
  }
  terminals.set(PRIMARY_TERMINAL_ID, primaryTerm)

  let openExtraTerminal = (): Promise<string | null> => Promise.resolve(null)
  let closeTerminalById = (_id: string): Promise<void> => Promise.resolve()

  const wmShell = new WmShell(stage, mainRoot, {
    configure: (id, size, states, force) => {
      compositor?.handleWindowConfigure(id, size, states, force)
    },
    focusChanged: (focusedId) => {
      compositor?.handleWindowFocusChanged(focusedId)
      if (!focusedId) return
      const term = terminals.get(focusedId)
      if (term) term.view.focus()
    },
    focusRefreshed: (focusedId) => restoreDomFocus(focusedId),
    closeRequested: (id) => {
      if (compositor?.handleWindowCloseRequested(id)) return
      if (terminals.has(id)) void closeTerminalById(id)
    },
    layerDismissed: (layer) => {
      if (layer.kind === LayerKind.Confirm) {
        confirmBar.handleLayerDismissed(layer.id)
        return
      }
      compositor?.handleLayerDismissed(layer)
    },
    layoutApplied: () => {
      compositor?.handleLayoutReported()
    },
    newTerminal: () => {
      void openExtraTerminal()
    },
    confirmClipboard: () => {
      void compositor?.confirmPendingClipboardExport()
    },
    keyboard: () => {
      const host = compositor
      if (!host) return null
      return {
        keyDown: (event) => host.handleKeyDown(event),
        keyUp: (event) => host.handleKeyUp(event),
        blur: () => host.handleBlur(),
      }
    },
  })

  wmShell.addTerminal(primaryWindow(container))

  controlChanged = accessory(focusedTerminalView)
  fitViewport(() => {
    wmShell.updateViewport()
    compositor?.updateOutput({
      width: Math.max(1, Math.round(window.innerWidth)),
      height: Math.max(1, Math.round(window.innerHeight)),
      scale: Math.max(1, window.devicePixelRatio || 1),
    })
  })

  primaryView.focus()

  activeController = {
    visibleLines: () => focusedTerminalView()?.visibleLines() ?? [],
    setLayout: (mode) => wmShell.setLayout(mode),
    openTerminal: () => openExtraTerminal(),
    exportClipboard: (write) =>
      compositor?.exportSelectionToHostClipboard(write) ??
      Promise.resolve({ ok: false, error: 'Compositor unavailable' }),
    importClipboard: (text) => compositor?.importHostClipboardText(text),
    snapshot: () => {
      const connGen = compositor?.focusedConnectionGen ?? null
      const cursor = connGen !== null ? compositor?.getAppliedCursor(connGen) : undefined
      return {
        layout: wmShell.mode,
        focusedId: wmShell.engine.focusedId,
        windowIds: wmShell.engine.windowIds,
        cursorCss: cursor?.css ?? null,
        cursorHotspot: cursor ? { x: cursor.hotspotX, y: cursor.hotspotY } : null,
        imeEnabled: Boolean(compositor && compositor.imeElement === document.activeElement),
        popupCount: compositor?.popupCount ?? 0,
        waylandSurfaces: compositor?.surfaceCount ?? 0,
        gpuBindings: compositor?.gpuBindingCount ?? 0,
      }
    },
  }

  function ask(text: string, answer: Listener) {
    primaryView.output(text)
    input = answer
  }

  async function load() {
    input = undefined
    confirmBar.cancelAll()
    announceStatus('Booting')
    try {
      checkContext(globalThis.isSecureContext, globalThis.crossOriginIsolated, self === top)
      const app = await import('../session/browser')
      session = app.session
    } catch (error) {
      const detail = `${describe(error)} Open this page in its own HTTPS tab and retry.`
      announceStatus(detail)
      primaryView.notice(detail)
      confirmBar.showBanner({
        id: ConfirmId.Error,
        title: detail,
        actions: [{ id: 'retry', label: 'Retry', primary: true, onClick: () => void load() }],
      })
      ask('Press Enter to retry: ', (key) => {
        if (key === Key.Enter) void load()
      })
      return
    }
    const { columns, rows } = primaryView.geometry()
    session.resize(columns, rows)
    session.output = primaryView.write
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void session?.checkpoint()
    })
    const wired = connect(
      session,
      primaryTerm,
      terminals,
      wmShell,
      confirmBar,
      ask,
      (listener) => {
        input = listener
      },
      () => `terminal-${nextTerminalNumber++}`,
      (armed) => controlChanged(armed),
      (next) => {
        compositor = next
      },
    )
    openExtraTerminal = wired.openExtraTerminal
    closeTerminalById = wired.closeTerminalById
  }
  void load()
}

function connect(
  session: Session,
  primary: ManagedTerminal,
  terminals: Map<string, ManagedTerminal>,
  wmShell: WmShell,
  confirmBar: ConfirmBar,
  ask: (text: string, answer: Listener) => void,
  listen: (listener?: Listener) => void,
  allocateId: () => string,
  controlChanged: (armed: boolean) => void,
  setCompositor: (host: CompositorHost | undefined) => void,
) {
  let compositor: CompositorHost | undefined
  let compositorGeneration = 0
  let resetRetryAbort: AbortController | undefined

  function stopCompositor() {
    compositorGeneration++
    compositor?.dispose()
    compositor = undefined
    setCompositor(undefined)
  }

  async function startCompositor() {
    if (compositor) return
    if (session.state.closing || session.state.releasing || session.state.phase !== Phase.Ready) {
      return
    }
    const generation = ++compositorGeneration
    try {
      const wayland = await session.openWayland()
      if (
        generation !== compositorGeneration ||
        session.state.closing ||
        session.state.releasing ||
        session.state.phase !== Phase.Ready
      ) {
        return
      }
      compositor = new CompositorHost({
        container: stage,
        overlayRoot: mainRoot,
        wm: wmShell.compositorPort,
        wayland,
        onClipboardStatus: (message) => primary.view.notice(message),
        onClipboardPending: (hasPending) => wmShell.setPendingClipboard(hasPending),
        onError: (message) => primary.view.notice(message),
      })
      setCompositor(compositor)
    } catch {
      // Session closed or aborted before Wayland listener came up.
    }
  }

  /** Closing the last window of a live session powers it off, whoever owned the window. */
  let liveWindowCount = wmShell.engine.windowCount
  wmShell.engine.frame.subscribe((frame) => {
    const emptied = liveWindowCount > 0 && frame.windows.size === 0
    liveWindowCount = frame.windows.size
    if (!emptied || !compositor) return
    if (session.state.phase !== Phase.Ready || session.state.closing || session.state.releasing) {
      return
    }
    void session.requestPowerAction(POWER_OFF_MODE)
  }, new AbortController().signal)

  function ensurePrimaryMounted() {
    if (!wmShell.engine.get(PRIMARY_TERMINAL_ID)) wmShell.addTerminal(primaryWindow(primary.mount))
  }

  function reopen(clearScreen = true) {
    listen()
    confirmBar.cancelAll()
    ensurePrimaryMounted()
    if (clearScreen) primary.view.clear()
    announceStatus('Booting')
    primary.view.focus()
    return session.open()
  }

  function enterToReopen(promptText: string, buttonLabel: string) {
    confirmBar.showBanner({
      id: ConfirmId.Halted,
      title: promptText.trim(),
      actions: [{ id: 'boot', label: buttonLabel, primary: true, onClick: () => void reopen() }],
    })
    ask(promptText, (key) => {
      if (key === Key.Enter) void reopen()
    })
  }

  function disposeSecondaryEntry(term: ManagedTerminal) {
    if (term.primary) return
    if (term.lifecycle) term.lifecycle.disposed = true
    if (term.port) term.port.io.output = undefined
    wmShell.removeWindow(term.id)
    if (terminals.delete(term.id)) {
      term.view.dispose()
      term.mount.remove()
    }
  }

  function removeSecondaryDom(id: string) {
    const term = terminals.get(id)
    if (!term || term.primary) return
    disposeSecondaryEntry(term)
  }

  function handleTerminalExited(id: string) {
    if (!wmShell.engine.get(id)) {
      removeSecondaryDom(id)
      return
    }
    if (wmShell.engine.windowCount <= 1) {
      void session.requestPowerAction(POWER_OFF_MODE)
      return
    }
    if (id === PRIMARY_TERMINAL_ID) {
      wmShell.removeWindow(id)
      return
    }
    removeSecondaryDom(id)
  }

  async function closeTerminalById(id: string) {
    const term = terminals.get(id)
    if (!term || !wmShell.engine.get(id)) return
    if (wmShell.engine.windowCount <= 1) {
      await session.requestPowerAction(POWER_OFF_MODE)
      return
    }
    if (term.primary) {
      wmShell.removeWindow(id)
      await session.closePrimaryTerminal()
      return
    }
    if (term.lifecycle) term.lifecycle.disposed = true
    if (term.port) term.port.io.output = undefined
    wmShell.removeWindow(id)
    await term.port?.close()
    disposeSecondaryEntry(term)
  }

  async function openExtraTerminal(): Promise<string | null> {
    if (session.state.phase !== Phase.Ready || session.state.closing || session.state.releasing) {
      return null
    }
    const { bootId } = session.state
    const isSameLiveBoot = () =>
      session.state.phase === Phase.Ready &&
      !session.state.closing &&
      !session.state.releasing &&
      session.state.bootId === bootId
    const id = allocateId()
    const mount = document.createElement('div')
    mount.className = 'wos-terminal-mount'
    mount.dataset.terminalId = id
    let port: ManagedTerminalPort | undefined
    let view: View
    const lifecycle = { disposed: false }
    const safeNotice = (message: string) => {
      if (lifecycle.disposed) return
      view.notice(message)
    }
    try {
      view = await openTerminal(mount, {
        resize: (cols, rows) => port?.io.resize(cols, rows),
        attached: () => isSameLiveBoot() && Boolean(port?.io.attached),
        writeInput: (bytes) => port?.io.send(bytes) ?? Promise.resolve(),
        controlChanged,
        report: (error) => safeNotice(describe(error)),
      })
    } catch (error) {
      mount.remove()
      primary.view.notice(describe(error))
      return null
    }
    if (!isSameLiveBoot()) {
      lifecycle.disposed = true
      view.dispose()
      mount.remove()
      return null
    }
    const { columns, rows } = view.geometry()
    const opened = await session.openExtraTerminal(
      { cols: columns, rows },
      {
        output: view.write,
        onExited: () => handleTerminalExited(id),
        onFailed: safeNotice,
      },
    )
    if (!opened) {
      lifecycle.disposed = true
      view.dispose()
      mount.remove()
      return null
    }
    if (!isSameLiveBoot()) {
      lifecycle.disposed = true
      opened.io.output = undefined
      await opened.close()
      view.dispose()
      mount.remove()
      return null
    }
    port = opened
    const term: ManagedTerminal = { id, view, mount, primary: false, port, lifecycle }
    terminals.set(id, term)
    wmShell.addTerminal({ id, title: id.replace('terminal-', 'tty'), mount })
    view.focus()
    return id
  }

  function disposeSecondaryTerminals() {
    for (const term of Array.from(terminals.values())) {
      disposeSecondaryEntry(term)
    }
  }

  function handleClosed(state: State) {
    ensurePrimaryMounted()
    if (state.haltReason === HaltReason.Reboot && !state.saveError && !state.message) {
      void reopen(true)
      return
    }
    if (state.ownershipLost || state.haltReason === HaltReason.OwnershipLost) {
      const msg = 'Workspace ownership was lost. Session paused.'
      announceStatus(msg, 'Paused')
      primary.view.notice(msg)
      enterToReopen('Press Enter to reopen: ', 'Reopen')
      return
    }
    if (state.haltReason === HaltReason.Released) {
      const msg = 'Workspace released.'
      announceStatus(msg, 'Released')
      primary.view.notice(msg)
      enterToReopen('Workspace released. Press Enter to reopen: ', 'Reopen')
      return
    }
    if (state.saveError || (state.message && state.haltReason !== HaltReason.InitExited)) {
      const err = state.saveError ?? state.message!
      announceStatus(err, 'Error')
      primary.view.notice(err)
      enterToReopen('Press Enter to retry: ', 'Retry')
      return
    }
    if (state.haltReason === HaltReason.InitExited) {
      const panic = state.message ?? 'Kernel panic: init exited'
      announceStatus(panic, 'Halted')
      primary.view.notice(`${panic} — Press Enter to reboot.`)
      enterToReopen('Press Enter to reboot: ', 'Reboot')
      return
    }
    if (state.haltReason === HaltReason.Halt) {
      announceStatus('System halted (CPU stopped).', 'Halted')
      enterToReopen('\r\nSystem halted (CPU stopped). Press Enter to boot again: ', 'Boot')
      return
    }
    announceStatus('System halted.', 'Halted')
    enterToReopen('\r\nSystem halted. Press Enter to boot again: ', 'Boot')
  }

  async function retryResetFlow(message: string) {
    resetRetryAbort?.abort()
    const abort = new AbortController()
    resetRetryAbort = abort
    try {
      const confirmed = await confirmBar.request(
        {
          id: ConfirmId.RetryReset,
          title: 'Home may be partially removed. Retry reset?',
          detail: message,
          confirmLabel: 'Retry reset',
          cancelLabel: 'Close session',
          danger: true,
        },
        abort.signal,
      )
      if (abort.signal.aborted) return
      if (confirmed) await session.resetHome()
      else await session.close()
    } catch (error) {
      if (!abort.signal.aborted) primary.view.notice(describe(error))
    }
  }

  function busyKey(key: string) {
    if (key === Key.Retry) return void reopen()
    if (key !== Key.Take) return
    listen()
    confirmBar.cancelAll()
    primary.view.clear()
    announceStatus('Taking over workspace')
    void session.takeOver()
  }

  function handleRecover(state: State) {
    ensurePrimaryMounted()
    if (state.phase === Phase.Closed) return handleClosed(state)
    if (state.phase === Phase.Busy) {
      const msg = state.message ?? '/home/user is held by another tab'
      announceStatus(msg, 'Busy')
      primary.view.notice(msg)
      confirmBar.showBanner({
        id: ConfirmId.Busy,
        title: msg,
        actions: [
          { id: 'retry', label: 'Retry', onClick: () => busyKey(Key.Retry) },
          { id: 'takeover', label: 'Take over', primary: true, onClick: () => busyKey(Key.Take) },
        ],
      })
      return ask('Take over or retry? [t/r] ', busyKey)
    }
    const msg = state.message ?? 'Boot failed.'
    announceStatus(msg, 'Error')
    primary.view.notice(msg)
    if (state.resetFailed) {
      void retryResetFlow(msg)
      return
    }
    enterToReopen('Press Enter to retry: ', 'Retry')
  }

  session.confirmations = {
    confirmReset: (signal) =>
      confirmBar.request(
        {
          id: ConfirmId.Reset,
          title: 'Delete everything in /home/user and reboot?',
          detail: 'All files in /home/user will be permanently erased.',
          confirmLabel: 'Reset home',
          danger: true,
        },
        signal,
      ),
    confirmClean: (paths, signal) =>
      confirmBar.request(
        {
          id: ConfirmId.Clean,
          title: 'Discard saved system edits?',
          detail: summarizeHeldPaths(paths),
          confirmLabel: 'Discard originals',
          danger: true,
        },
        signal,
      ),
  }

  session.onReleaseRequested = () => {
    confirmBar.showBanner({
      id: ConfirmId.Release,
      title: 'Another tab requested /home/user.',
      detail: 'Releasing will power off this session and save OPFS.',
      actions: [
        {
          id: 'dismiss',
          label: 'Dismiss',
          onClick: () => confirmBar.dismissBanner(ConfirmId.Release),
        },
        {
          id: 'release',
          label: 'Release workspace',
          primary: true,
          danger: true,
          onClick: () => {
            confirmBar.dismissBanner(ConfirmId.Release)
            void session.releaseWorkspace()
          },
        },
      ],
    })
  }

  let activeBootId: number | undefined
  session.onPrimaryExited = () => handleTerminalExited(PRIMARY_TERMINAL_ID)
  session.onOutputError = (error) => primary.view.notice(describe(error))
  session.onSaveError = primary.view.notice
  session.onStopping = async () => {
    activeBootId = undefined
    resetRetryAbort?.abort()
    resetRetryAbort = undefined
    confirmBar.cancelAll()
    stopCompositor()
    disposeSecondaryTerminals()
    listen()
  }
  session.onChange = (state) => {
    if (state.closing || state.releasing) return
    if (state.phase === Phase.Booting) {
      activeBootId = undefined
      primary.view.clear()
      announceStatus('Booting')
      return
    }
    if (state.phase === Phase.Resetting) {
      activeBootId = undefined
      ensurePrimaryMounted()
      confirmBar.cancelAll()
      primary.view.clear()
      announceStatus('Resetting home')
      return
    }
    if (state.phase !== Phase.Ready) {
      activeBootId = undefined
      stopCompositor()
      return handleRecover(state)
    }
    const backend = (state.backend ?? 'opfs').toUpperCase()
    const readyStatus = state.message
      ? `${state.message} Ready · /home/user · ${backend}`
      : `Ready · /home/user · ${backend}`
    announceStatus(readyStatus)
    if (state.bootId !== activeBootId) {
      activeBootId = state.bootId
      if (!compositor) void startCompositor()
      ensurePrimaryMounted()
      primary.view.focus()
    }
  }
  void session.open()
  return { openExtraTerminal, closeTerminalById }
}
