import { runLauncher } from '../launcher/launcher'
import type { Session } from '../session/session'
import { Phase } from '../session/state'
import { describe } from '../session/storage'
import { openTerminal } from '../terminal/terminal'
import { accessory } from './accessory'
import { fitViewport } from './viewport'
import { controls } from './controls'

const container = document.querySelector<HTMLElement>('#terminal')!
const notice = document.querySelector('#notice')!
let view: Awaited<ReturnType<typeof openTerminal>> | undefined
export const visibleLines = () => view?.visibleLines() ?? []

export function desktop(session: Session) {
  fitViewport()
  const controlChanged = accessory(() => view)
  const { reset, update } = controls(session, () => view?.focus())
  let lifetime: AbortController | undefined
  let opening: Promise<void> | undefined
  const report = (error: unknown) => {
    notice.textContent = describe(error)
  }

  async function launch(signal: AbortSignal) {
    const terminal = await openTerminal(container, {
      resize: (cols, rows) => session.resize(cols, rows),
      attached: () => !signal.aborted && session.state.phase === Phase.Running && session.attached,
      writeInput: (bytes) => session.writeInput(bytes),
      controlChanged,
      report,
    })
    if (signal.aborted) return terminal.dispose()
    view = terminal
    session.output = terminal.write
    const { prompt, output } = terminal
    const initialProgram = (session: Session) =>
      runLauncher(session, { prompt, output, reset, signal })
    terminal.focus()
    void initialProgram(session).then(
      () => {
        if (!signal.aborted) void session.close()
      },
      (error) => {
        if (!signal.aborted) void session.close().then(() => report(error))
      },
    )
  }

  session.onStopping = async () => {
    lifetime?.abort()
    await opening
    await view?.joinRead()
  }
  return () => {
    const { phase, closing } = session.state
    const active = phase === Phase.Ready || phase === Phase.Running
    if (phase === Phase.Booting) notice.textContent = ''
    update(active)
    container.hidden = !active
    if (closing || phase === Phase.Resetting) return
    if (lifetime?.signal.aborted) {
      session.output = undefined
      view?.dispose()
      view = undefined
      lifetime = undefined
      notice.textContent = ''
    }
    if (!active || lifetime) return
    lifetime = new AbortController()
    opening = launch(lifetime.signal).catch((error) => {
      void session.close().then(() => report(error))
    })
  }
}
