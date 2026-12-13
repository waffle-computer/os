import { confirmReset, runLauncher } from '../launcher/launcher'
import type { Session } from '../session/session'
import { Phase, Stage, type State } from '../session/state'
import { checkContext, describe } from '../session/storage'
import { openTerminal, type View } from '../terminal/terminal'
import { accessory } from './accessory'
import { bootLog } from './log'
import { fitViewport } from './viewport'

const container = document.querySelector<HTMLElement>('#terminal')!
const Key = { Interrupt: '\x03', Enter: '\r', Take: 't', Retry: 'r' } as const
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
      if (bytes.length === 1) input?.(decoder.decode(bytes).toLowerCase())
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
  const lazy = new URLSearchParams(location.search).get('preload') === '0'
  let skip = new AbortController()
  let launcher: AbortController | undefined
  let restarting = false
  let saveError: string | undefined

  function options() {
    listen()
    skip = new AbortController()
    return lazy ? undefined : { signal: skip.signal }
  }
  const reset = () => session.resetHome(options())
  function reopen() {
    log.begin()
    return session.open(options())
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
    log.begin()
    void session.takeOver(options())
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

  const interrupt = (key: string) => {
    if (key === Key.Interrupt) skip.abort()
  }
  session.onBoot = (event) => {
    if (event.stage === Stage.Preload) listen(interrupt)
    if (event.stage === Stage.Ready) listen()
    log.stage(event)
  }
  session.onStopping = async () => {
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
    if (state.phase !== Phase.Ready && state.phase !== Phase.Running) return recover(state)
    if (state.saveError && saveError !== state.saveError) terminal.notice(state.saveError)
    saveError = state.saveError
    if (!launcher && state.message) log.ok(state.message)
    log.activity(state)
    if (launcher) return
    launcher = new AbortController()
    void launch(launcher.signal)
  }
  void session.open(options())
}
