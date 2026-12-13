import { Phase, Stage, type BootEvent, type State } from '../session/state'
import type { Progress } from '../session/preload'
import type { View } from '../terminal/terminal'
import { bold, dim, Reset, summary } from './summary'

const Label = {
  Ok: '  \x1b[32mOK  ',
  Warn: ' \x1b[33mWARN ',
  Failed: '\x1b[31mFAILED',
} as const
const CLEAR_LINE = '\r\x1b[2K'
const MIB = 1024 * 1024
const CELLS = 16
const INDENT = '         '

export function formatDuration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

function meter({ completed, total, current, failed }: Progress, width: number) {
  const bar = (cells: number) => {
    const filled = Math.floor(((completed + failed) / total) * cells)
    return '█'.repeat(filled) + '░'.repeat(cells - filled)
  }
  const count = `${completed}/${total}  ${current}`
  const tail = `${count} (Ctrl-C to skip)`
  const full = `Preloading system image [${bar(CELLS)}] ${tail}`
  if (width > full.length + INDENT.length) return INDENT + full
  if (width > full.length) return full
  const compact = Math.min(CELLS, width - tail.length - 4)
  if (compact > 0) return `[${bar(compact)}] ${tail}`
  return tail.slice(0, Math.max(0, width - 1))
}

function stageText(text: string, ms: number, columns: number) {
  const duration = `(${formatDuration(ms)})`
  const available = columns - INDENT.length
  if (text.length + duration.length + 1 <= available) return text + ' ' + dim(duration)
  const words = text.split(' ')
  const rows: string[] = []
  let row = ''
  for (const word of words) {
    if (row && row.length + word.length + 1 > available) {
      rows.push(row)
      row = ''
    }
    row += (row ? ' ' : '') + word
  }
  if (row.length + duration.length + 1 > available) {
    rows.push(row)
    row = ''
  }
  rows.push(row + (row ? ' ' : '') + dim(duration))
  return rows.join('\r\n' + INDENT)
}

export function bootLog(view: View) {
  const live = document.querySelector('[role=status]')!
  let start = performance.now()
  let previous = start
  const announce = (text: string) => {
    live.textContent = text
  }
  function prompt(text: string) {
    view.output(text)
    live.textContent += ' ' + text
  }
  function line(label: string, message: string, elapsed?: number) {
    const text =
      elapsed === undefined ? message : stageText(message, elapsed, view.geometry().columns)
    view.output(`[${label}${Reset}] ${text}\r\n`)
    announce(message)
  }
  const ok = (text: string) => line(Label.Ok, text)
  const warn = (text: string) => line(Label.Warn, text)
  const fail = (text: string) => line(Label.Failed, text)

  function step(text: string, label: string = Label.Ok) {
    const now = performance.now()
    line(label, text, now - previous)
    previous = now
  }

  function finish({ completed, total, failed }: Progress, skipped: boolean) {
    view.output(CLEAR_LINE)
    const count = `${completed}/${total}`
    if (skipped)
      return step(`Skipped remaining predownload (${count} ready; rest load on demand)`, Label.Warn)
    if (failed)
      return step(
        `Preloaded ${count} programs (${failed} failed; use pkg install NAME to retry)`,
        Label.Warn,
      )
    step(`Preloaded ${count} system programs`)
  }

  function stage(event: BootEvent) {
    switch (event.stage) {
      case Stage.Preflight:
        previous = event.startedAt
        return step('Checked browser features')
      case Stage.Storage: {
        const usage = event.storage.estimate?.usage
        const size = usage === undefined ? '' : ` (${(usage / MIB).toFixed(1)} MiB used)`
        return step('Mounted OPFS workspace /home/user' + size)
      }
      case Stage.Mounts:
        return step(`Mounted tmpfs on ${event.paths.join(', ')}`)
      case Stage.Programs:
        return step(`Registered ${event.total} system programs`)
      case Stage.Preload:
        view.output(CLEAR_LINE + meter(event.progress, view.geometry().columns))
        return
      case Stage.Ready:
        if (event.progress) finish(event.progress, event.skipped)
        if (event.message) ok(event.message)
        view.output(
          summary(
            performance.now() - start,
            navigator.hardwareConcurrency,
            view.geometry().columns,
          ),
        )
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
    view.output(bold('Waffle OS') + dim(' · POSIX on WebAssembly') + '\r\n\r\n')
    announce('Booting Waffle OS')
  }
  return { stage, begin, activity, announce, prompt, warn, fail, ok }
}
