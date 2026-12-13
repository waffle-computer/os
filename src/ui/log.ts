import { Phase, Stage, type BootEvent, type State } from '../session/state'
import type { Progress } from '../session/preload'
import type { View } from '../terminal/terminal'

const Label = {
  Ok: '\x1b[32m[  OK  ]',
  Warn: '\x1b[33m[ WARN ]',
  Failed: '\x1b[31m[FAILED]',
} as const
const CLEAR_LINE = '\r\x1b[2K'
const RESET = '\x1b[0m'
const CELLS = 16

function meter({ completed, total, current, failed }: Progress, width: number, time: string) {
  const filled = Math.floor(((completed + failed) / total) * CELLS)
  const bar = '█'.repeat(filled) + '░'.repeat(CELLS - filled)
  const count = `${completed}/${total}  ${current}`
  const tail = `${count} (Ctrl-C to skip)`
  const full = `Preloading system image [${bar}] ${tail}`
  if (width > full.length + 20) return `${time}          ${full}`
  if (width > full.length) return full
  if (width > tail.length + 11) return `Preloading ${tail}`
  return tail.slice(0, Math.max(0, width - 1))
}

export function bootLog(view: View) {
  const live = document.querySelector('[role=status]')!
  let start = performance.now()
  const announce = (text: string) => {
    live.textContent = text
  }
  function prompt(text: string) {
    view.output(text)
    live.textContent += ' ' + text
  }
  const time = () => {
    const seconds = ((performance.now() - start) / 1000).toFixed(3).padStart(7)
    return `\x1b[2m[${seconds}]${RESET}`
  }
  function line(label: string, message: string) {
    view.output(`${time()} ${label}${RESET} ${message}\r\n`)
    announce(message)
  }
  const ok = (text: string) => line(Label.Ok, text)
  const warn = (text: string) => line(Label.Warn, text)
  const fail = (text: string) => line(Label.Failed, text)

  function finish({ completed, total, failed }: Progress, skipped: boolean) {
    view.output(CLEAR_LINE)
    const count = `${completed}/${total}`
    if (skipped) return warn(`Skipped remaining predownload (${count} ready; rest load on demand)`)
    if (failed)
      return warn(`Preloaded ${count} programs (${failed} failed; use pkg install NAME to retry)`)
    ok(`Preloaded ${count} system programs (base, diffutils, jq, tar, python)`)
  }

  function stage(event: BootEvent) {
    switch (event.stage) {
      case Stage.Preflight:
        return ok('Verified cross-origin isolation and SharedArrayBuffer')
      case Stage.Storage:
        return ok('Mounted OPFS root filesystem at /home/user')
      case Stage.Mounts:
        return ok(`Mounted tmpfs on ${event.paths.join(', ')}`)
      case Stage.Programs:
        return ok(`Registered ${event.total} system programs`)
      case Stage.Preload:
        view.output(CLEAR_LINE + meter(event.progress, view.geometry().columns, time()))
        return
      case Stage.Ready:
        if (event.progress) finish(event.progress, event.skipped)
    }
  }

  function activity(state: State) {
    if (state.releasing) return announce('Releasing workspace')
    if (state.phase === Phase.Running) return announce(`Running ${state.running ?? ''}`)
    if (state.loading) return announce(`Loading ${state.loading}`)
    const detail = state.saveError ?? state.message ?? ''
    announce(`Ready · ${state.defaults?.cwd} · ${state.backend?.toUpperCase()} ${detail}`)
  }

  function begin() {
    start = performance.now()
    view.clear()
    view.output('Waffle OS 0.1 (wasm32-wasi) tty1\r\n\r\n')
    announce('Booting Waffle OS')
  }
  return { stage, begin, activity, announce, prompt, warn, fail, ok }
}
