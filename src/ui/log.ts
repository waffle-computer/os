import { Phase, Stage, type BootEvent, type State } from '../session/state'
import type { View } from '../terminal/terminal'
import { bold, dim, Reset, summary } from './summary'

const Label = {
  Ok: '  \x1b[32mOK  ',
  Warn: ' \x1b[33mWARN ',
  Failed: '\x1b[31mFAILED',
} as const
const MIB = 1024 * 1024
const INDENT = '         '

export function formatDuration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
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

  function step(text: string) {
    const now = performance.now()
    line(Label.Ok, text, now - previous)
    previous = now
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
      case Stage.Upgrade:
        return step(event.release + ' · ' + event.detail)
      case Stage.Image:
        if (event.held.length) warn('Saved system edits. Run status to see the paths.')
        return step(`Installed ${event.installed}/${event.total} system programs on OPFS`)
      case Stage.Ready:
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
