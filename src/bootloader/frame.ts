import { BootView, type BootViewValue } from './contract'

/** Keep feedback beside the targets or, for longer reports, above the actions. */
export function createBootFrame(doc: Document, view: BootViewValue, content: Node) {
  const main = doc.createElement('div')
  main.className = 'boot-main'
  main.append(content)

  const frame = doc.createElement('div')
  frame.className = 'boot-frame'
  frame.append(main)

  const status = doc.createElement('div')
  status.className = 'boot-status'
  status.setAttribute('aria-live', 'polite')
  if (view === BootView.Root) main.append(status)
  else frame.append(status)

  const bottomBar = doc.createElement('div')
  bottomBar.className = 'boot-bottombar'
  frame.append(bottomBar)
  return { frame, status, bottomBar }
}
