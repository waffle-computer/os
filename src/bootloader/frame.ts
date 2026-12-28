import { ShellMode, type ShellModeValue } from '../shell-mode'
import { BootDataset, BootView, type BootViewValue } from './contract'

const STATUS = 'boot-status'
export const STARTING_DESKTOP = 'Starting Desktop...'

/** Reuse the frame's live region, clipping only the Console handoff, never its errors. */
export function resetBootStatus(status: HTMLElement, mode?: ShellModeValue): void {
  const quiet = mode === ShellMode.Console
  status.className = quiet ? `${STATUS} sr-only` : STATUS
  delete status.dataset[BootDataset.Error]
  status.replaceChildren()
  status.textContent = quiet ? 'Starting /dev/console...' : ''
}

/** Keep feedback beside the targets or, for longer reports, above the actions. */
export function createBootFrame(doc: Document, view: BootViewValue, content: Node) {
  const main = doc.createElement('div')
  main.className = 'boot-main'
  main.append(content)

  const frame = doc.createElement('div')
  frame.className = 'boot-frame'
  frame.append(main)

  const status = doc.createElement('div')
  status.className = STATUS
  status.setAttribute('aria-live', 'polite')
  if (view === BootView.Root) main.append(status)
  else frame.append(status)

  const bottomBar = doc.createElement('div')
  bottomBar.className = 'boot-bottombar'
  frame.append(bottomBar)
  return { frame, status, bottomBar }
}
