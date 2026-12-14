import { CompositorHost, type ClipboardExportResult } from '../compositor/host'
import { confirmReset, runLauncher } from '../launcher/launcher'
import type { Session, TerminalChannel } from '../session/session'
import { Phase, type State } from '../session/state'
import { checkContext, describe } from '../session/storage'
import { openTerminal, type View } from '../terminal/terminal'
import { KeyForwardResult, WindowKind, type LayoutModeValue } from '../wm'
import { accessory } from './accessory'
import { bootLog } from './log'
import { fitViewport } from './viewport'
import { WmShell } from './wm-shell'

const PRIMARY_TERMINAL_ID = 'terminal-1'
const stage = document.querySelector<HTMLElement>('#desktop-stage')!
const container = document.querySelector<HTMLElement>('#terminal')!
const mainRoot = document.querySelector<HTMLElement>('main')!
const Key = { Enter: '\r', Take: 't', Retry: 'r', Interrupt: '\x03' } as const
const decoder = new TextDecoder()

interface ManagedTerminal {
  readonly id: string
  readonly view: View
  readonly mount: HTMLElement
  readonly primary: boolean
  channel?: TerminalChannel
  launcher?: AbortController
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

export async function desktop() {
  let session: Session | undefined
  let input: Listener | undefined
  let compositor: CompositorHost | undefined
  let nextTerminalNumber = 2
  const terminals = new Map<string, ManagedTerminal>()

  const focusedTerminalView = (): View | undefined => {
    const focusedId = wmShell.tree.focusedId
    if (focusedId) {
      const entry = terminals.get(focusedId)
      if (entry) return entry.view
    }
    return terminals.get(PRIMARY_TERMINAL_ID)?.view
  }

  let controlChanged = (_armed: boolean) => {}

  const report = (error: unknown) => {
    focusedTerminalView()?.notice(describe(error))
  }

  const primaryView = await openTerminal(container, {
    resize: (cols, rows) => session?.resize(cols, rows),
    attached: () => session?.state.phase === Phase.Running && session.attached,
    writeInput: (bytes) => session!.writeInput(bytes),
    idleInput: (bytes) => {
      if (bytes.length !== 1) return
      const key = decoder.decode(bytes).toLowerCase()
      if (key === Key.Interrupt) session?.cancelLaunch()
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
    onConfigure: (id, width, height, states) => {
      compositor?.handleWindowConfigure(id, width, height, states)
    },
    onFocusChanged: (focusedId) => {
      compositor?.handleWindowFocusChanged(focusedId)
      if (!focusedId) return
      const term = terminals.get(focusedId)
      if (term) term.view.focus()
    },
    onFocusRefreshed: (focusedId) => {
      const term = terminals.get(focusedId)
      if (term) {
        term.view.focus()
        return
      }
      compositor?.restoreWindowDomFocus(focusedId)
    },
    onCloseRequested: (id) => {
      if (compositor?.handleWindowCloseRequested(id)) return
      if (terminals.has(id)) void closeTerminalById(id)
    },
    onLayoutReported: () => {
      compositor?.handleLayoutReported()
    },
    onNewTerminal: () => {
      void openExtraTerminal()
    },
    onConfirmClipboard: () => {
      void compositor?.confirmPendingClipboardExport()
    },
    onKeyDown: (event) => compositor?.handleKeyDown(event) ?? KeyForwardResult.Ignored,
    onKeyUp: (event) => compositor?.handleKeyUp(event) ?? false,
  })

  wmShell.tree.addWindow({
    id: PRIMARY_TERMINAL_ID,
    kind: WindowKind.Terminal,
    title: 'tty1',
    mount: container,
    focus: true,
  })

  controlChanged = accessory(focusedTerminalView)
  fitViewport(() => {
    wmShell.updateViewport()
    compositor?.updateOutput({
      width: Math.max(1, Math.round(window.innerWidth)),
      height: Math.max(1, Math.round(window.innerHeight)),
      scale: Math.max(1, Math.round(window.devicePixelRatio || 1)),
    })
  })

  const log = bootLog(primaryView)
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
      const snap = wmShell.tree.snapshot()
      const connGen = compositor?.focusedConnectionGen ?? null
      const cursor = connGen !== null ? compositor?.getAppliedCursor(connGen) : undefined
      return {
        layout: wmShell.mode,
        focusedId: snap.focusedId,
        windowIds: snap.windows.map((w) => w.id),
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
    log.prompt(text)
    input = answer
  }

  async function load() {
    input = undefined
    log.begin()
    try {
      checkContext(globalThis.isSecureContext, globalThis.crossOriginIsolated, self === top)
      const app = await import('../session/browser')
      session = app.session
    } catch (error) {
      log.fail(`${describe(error)} Open this page in its own HTTPS tab and retry.`)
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
      log,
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
  log: ReturnType<typeof bootLog>,
  ask: (text: string, answer: Listener) => void,
  listen: (listener?: Listener) => void,
  allocateId: () => string,
  controlChanged: (armed: boolean) => void,
  setCompositor: (host: CompositorHost | undefined) => void,
) {
  let compositor: CompositorHost | undefined
  let compositorGeneration = 0
  let restarting = false
  let primaryClosedByUser = false

  function stopCompositor() {
    compositorGeneration++
    compositor?.dispose()
    compositor = undefined
    setCompositor(undefined)
  }

  async function startCompositor() {
    if (compositor) return
    const generation = ++compositorGeneration
    try {
      const wayland = await session.openWayland()
      if (generation !== compositorGeneration) return
      compositor = new CompositorHost({
        container: stage,
        overlayRoot: mainRoot,
        windowTree: wmShell.tree,
        wayland,
        onWindowCountChange: (count) => {
          const { phase } = session.state
          if (phase !== Phase.Ready && phase !== Phase.Running) return
          if (count === 0 && wmShell.tree.snapshot().windows.length === 0) {
            void session.close()
            return
          }
          if (count === 0 && wmShell.tree.getEntry(PRIMARY_TERMINAL_ID)) {
            wmShell.tree.focus(PRIMARY_TERMINAL_ID)
            primary.view.focus()
          }
        },
        onClipboardStatus: (message) => primary.view.notice(message),
        onClipboardPending: (hasPending) => wmShell.setPendingClipboard(hasPending),
        onError: (message) => primary.view.notice(message),
      })
      setCompositor(compositor)
    } catch {
      // Session closed or aborted before Wayland listener came up.
    }
  }

  const reset = () => session.resetHome()
  function reopen() {
    listen()
    primaryClosedByUser = false
    ensurePrimaryMounted()
    log.begin()
    return session.open()
  }
  const reboot = async () => {
    restarting = true
    await session.close()
  }
  const enter = (text: string) =>
    ask(text, (key) => {
      if (key === Key.Enter) void reopen()
    })

  function ensurePrimaryMounted() {
    if (!wmShell.tree.getEntry(PRIMARY_TERMINAL_ID)) {
      wmShell.tree.addWindow({
        id: PRIMARY_TERMINAL_ID,
        kind: WindowKind.Terminal,
        title: 'tty1',
        mount: primary.mount,
        focus: true,
      })
    }
  }

  async function closeTerminalById(id: string) {
    const term = terminals.get(id)
    if (!term) return
    const liveWindows = wmShell.tree.snapshot().windows.length
    if (liveWindows <= 1) {
      await session.close()
      return
    }
    term.launcher?.abort()
    term.launcher = undefined
    wmShell.tree.removeWindow(id)
    if (term.primary) {
      primaryClosedByUser = true
      return
    }
    term.channel?.dispose()
    term.view.dispose()
    term.mount.remove()
    terminals.delete(id)
  }

  function launchTerminal(term: ManagedTerminal) {
    const controller = new AbortController()
    term.launcher = controller
    const signal = controller.signal
    const terminalSession = term.channel
      ? {
          get state() {
            return session.state
          },
          resolveDirectory: session.resolveDirectory.bind(session),
          listPrograms: session.listPrograms.bind(session),
          installProgram: session.installProgram.bind(session),
          cleanImages: session.cleanImages.bind(session),
          runForeground: term.channel.runForeground.bind(term.channel),
          close: session.close.bind(session),
          status: () => session.status(term.channel!.geometry),
          checkpoint: session.checkpoint.bind(session),
        }
      : session

    const run = async () => {
      const { prompt, output } = term.view
      const ports = {
        prompt,
        output,
        reset,
        reboot,
        closeTerminal: () => closeTerminalById(term.id),
        geometry: () =>
          term.channel?.geometry ?? {
            cols: term.view.geometry().columns,
            rows: term.view.geometry().rows,
          },
        signal,
      }
      try {
        await runLauncher(terminalSession, ports)
      } catch (error) {
        if (!signal.aborted) log.fail(describe(error))
      }
      if (!signal.aborted) await closeTerminalById(term.id)
    }
    void run()
  }

  async function openExtraTerminal(): Promise<string | null> {
    const { phase } = session.state
    if (phase !== Phase.Ready && phase !== Phase.Running) return null
    const id = allocateId()
    const mount = document.createElement('div')
    mount.className = 'wos-terminal-mount'
    mount.dataset.terminalId = id
    const channel = session.createTerminalChannel()
    let view: View
    try {
      view = await openTerminal(mount, {
        resize: (cols, rows) => channel.resize(cols, rows),
        attached: () => session.state.phase === Phase.Running && channel.attached,
        writeInput: (bytes) => channel.writeInput(bytes),
        idleInput: (bytes) => {
          if (bytes.length === 1 && decoder.decode(bytes) === Key.Interrupt) {
            channel.cancelLaunch()
          }
        },
        controlChanged,
        report: (error) => view.notice(describe(error)),
      })
    } catch (error) {
      channel.dispose()
      mount.remove()
      primary.view.notice(describe(error))
      return null
    }
    const { columns, rows } = view.geometry()
    channel.resize(columns, rows)
    channel.output = view.write
    const term: ManagedTerminal = { id, view, mount, primary: false, channel }
    terminals.set(id, term)
    wmShell.tree.addWindow({
      id,
      kind: WindowKind.Terminal,
      title: id.replace('terminal-', 'tty'),
      mount,
      focus: true,
    })
    view.focus()
    launchTerminal(term)
    return id
  }

  async function disposeSecondaryTerminals() {
    for (const term of Array.from(terminals.values())) {
      if (term.primary) continue
      term.launcher?.abort()
      term.launcher = undefined
      wmShell.tree.removeWindow(term.id)
      term.channel?.dispose()
      await term.view.joinRead().catch(() => {})
      term.view.dispose()
      term.mount.remove()
      terminals.delete(term.id)
    }
  }

  function closed(state: State) {
    const restart = restarting
    restarting = false
    primaryClosedByUser = false
    ensurePrimaryMounted()
    if (state.ownershipLost) {
      log.warn('Another tab took over /home/user. Session paused.')
      return enter('Press Enter to reopen: ')
    }
    if (state.saveError || state.message) {
      log.fail(state.saveError ?? state.message!)
      return enter('Press Enter to reopen: ')
    }
    if (!state.synced) return enter('Press Enter to reopen: ')
    if (restart) return void reopen()
    log.ok('Synced /home/user to OPFS')
    enter('System halted. Press Enter to boot again: ')
  }

  async function retryReset(signal: AbortSignal) {
    try {
      const confirmed = await confirmReset(primary.view.prompt, signal)
      if (signal.aborted) return
      if (confirmed) await reset()
      else await session.close()
    } catch (error) {
      if (!signal.aborted) log.fail(describe(error))
    }
  }

  function busyKey(key: string) {
    if (key === Key.Retry) return void reopen()
    if (key !== Key.Take) return
    listen()
    log.begin()
    void session.takeOver()
  }

  function recover(state: State) {
    primaryClosedByUser = false
    ensurePrimaryMounted()
    if (state.phase === Phase.Closed) return closed(state)
    if (state.phase === Phase.Busy) {
      log.warn(state.message!)
      return ask('Take over or retry? [t/r] ', busyKey)
    }
    log.fail(state.message!)
    if (!state.resetFailed) return enter('Press Enter to retry: ')
    primary.launcher = new AbortController()
    void retryReset(primary.launcher.signal)
  }

  session.onBoot = log.stage
  session.onSaveError = primary.view.notice
  session.onStopping = async () => {
    stopCompositor()
    await disposeSecondaryTerminals()
    primary.launcher?.abort()
    primary.launcher = undefined
    primaryClosedByUser = false
    listen()
    await primary.view.joinRead()
  }
  session.onChange = (state) => {
    if (state.closing) return
    if (state.phase === Phase.Booting) return
    if (state.phase === Phase.Resetting) {
      primaryClosedByUser = false
      ensurePrimaryMounted()
      log.begin()
      log.announce('Resetting home')
      return
    }
    if (state.phase !== Phase.Ready && state.phase !== Phase.Running) {
      stopCompositor()
      return recover(state)
    }
    log.activity(state)
    if (!compositor) void startCompositor()
    if (primary.launcher || primaryClosedByUser) return
    ensurePrimaryMounted()
    launchTerminal(primary)
  }
  void session.open()
  return { openExtraTerminal, closeTerminalById }
}
