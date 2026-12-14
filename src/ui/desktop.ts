import { CompositorHost } from '../compositor/host'
import { confirmReset, runLauncher } from '../launcher/launcher'
import type { Session } from '../session/session'
import { Phase, type State } from '../session/state'
import { checkContext, describe } from '../session/storage'
import { openTerminal, type View } from '../terminal/terminal'
import { accessory } from './accessory'
import { bootLog } from './log'
import { fitViewport } from './viewport'

const container = document.querySelector<HTMLElement>('#terminal')!
const compositorLayer = document.querySelector<HTMLElement>('#compositor-layer')!
const Key = { Enter: '\r', Take: 't', Retry: 'r', Interrupt: '\x03' } as const
const decoder = new TextDecoder()
let view: View | undefined
export const visibleLines = () => view?.visibleLines() ?? []

export async function desktop() {
  let session: Session | undefined
  let input: Listener | undefined
  const report = (error: unknown) => {
    view?.notice(describe(error))
  }
  view = await openTerminal(container, {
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
  const controlChanged = accessory(() => view)
  fitViewport()
  const terminal = view
  const log = bootLog(terminal)
  terminal.focus()

  function ask(text: string, answer: (key: string) => void) {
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
    const { columns, rows } = terminal.geometry()
    session.resize(columns, rows)
    session.output = terminal.write
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void session?.checkpoint()
    })
    connect(session, terminal, log, ask, (listener) => {
      input = listener
    })
  }
  void load()
}

type Listener = (key: string) => void
function connect(
  session: Session,
  terminal: View,
  log: ReturnType<typeof bootLog>,
  ask: (text: string, answer: Listener) => void,
  listen: (listener?: Listener) => void,
) {
  let launcher: AbortController | undefined
  let compositor: CompositorHost | undefined
  let compositorGeneration = 0
  let restarting = false

  function stopCompositor() {
    compositorGeneration++
    compositor?.dispose()
    compositor = undefined
  }

  async function startCompositor() {
    if (compositor) return
    const generation = ++compositorGeneration
    try {
      const wayland = await session.openWayland()
      if (generation !== compositorGeneration) return
      compositor = new CompositorHost({
        container: compositorLayer,
        wayland,
        onWindowCountChange: (count) => {
          if (count === 0) terminal.focus()
        },
        onError: (message) => terminal.notice(message),
      })
    } catch {
      // Session closed or aborted before Wayland listener came up.
    }
  }

  window.addEventListener('resize', () => {
    compositor?.updateOutput({
      width: Math.max(1, Math.round(window.innerWidth)),
      height: Math.max(1, Math.round(window.innerHeight)),
      scale: Math.max(1, Math.round(window.devicePixelRatio || 1)),
    })
  })

  const reset = () => session.resetHome()
  function reopen() {
    listen()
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

  async function launch(signal: AbortSignal) {
    const { prompt, output } = terminal
    const ports = { prompt, output, reset, reboot, signal }
    const initialProgram = (session: Session) => runLauncher(session, ports)
    try {
      await initialProgram(session)
    } catch (error) {
      if (!signal.aborted) log.fail(describe(error))
    }
    if (!signal.aborted) await session.close()
  }

  function closed(state: State) {
    const restart = restarting
    restarting = false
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
      const confirmed = await confirmReset(terminal.prompt, signal)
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
    if (state.phase === Phase.Closed) return closed(state)
    if (state.phase === Phase.Busy) {
      log.warn(state.message!)
      return ask('Take over or retry? [t/r] ', busyKey)
    }
    log.fail(state.message!)
    if (!state.resetFailed) return enter('Press Enter to retry: ')
    launcher = new AbortController()
    void retryReset(launcher.signal)
  }

  session.onBoot = log.stage
  session.onSaveError = terminal.notice
  session.onStopping = async () => {
    stopCompositor()
    launcher?.abort()
    launcher = undefined
    listen()
    await terminal.joinRead()
  }
  session.onChange = (state) => {
    if (state.closing) return
    if (state.phase === Phase.Booting) return
    if (state.phase === Phase.Resetting) {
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
    if (launcher) return
    launcher = new AbortController()
    void launch(launcher.signal)
  }
  void session.open()
}
