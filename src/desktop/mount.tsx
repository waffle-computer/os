import { render } from '@solidjs/web'
import { TopBar, Taskbar } from './bars'
import { Panel, type DesktopHost, type Windows } from './contracts'
import { Panels } from './panels'
import { openContext } from './context-menu'
import { onRelease } from './lifetime'
import { LockClock } from './lock-clock'
import type { Settings } from './preferences'
import { Desktop } from './shell'
import './styles.css'

const SECONDARY_BUTTON = 2

/** The host keeps the log's input field and the single accessible status. */
export function mountBoot(
  stage: HTMLElement,
  settings: Settings,
  message: () => string,
  signal: AbortSignal,
) {
  const root = stage.ownerDocument.createElement('div')
  root.className = 'desktop-boot'
  root.setAttribute('aria-hidden', 'true')
  onRelease(signal, settings.bind(root))
  const { clock24 } = settings.snapshot()
  const dispose = render(
    () => (
      <>
        <LockClock clock24={clock24} />
        <div class='desktop-boot-status'>
          <span class='boot-spinner' />
          <span class='boot-message'>{message()}</span>
        </div>
      </>
    ),
    root,
  )
  onRelease(signal, dispose)
  onRelease(signal, () => root.remove())
  stage.append(root)
}

function Controls(props: { desktop: Desktop }) {
  const notice = () => props.desktop.message() || props.desktop.services.progress?.()
  return (
    <>
      <TopBar desktop={props.desktop} />
      <Taskbar desktop={props.desktop} />
      <div class='desktop-notice' aria-live='polite' hidden={!notice()}>
        {notice()}
      </div>
    </>
  )
}

function mark(node: HTMLElement, name: string, signal: AbortSignal) {
  if (node.classList.contains(name)) return
  node.classList.add(name)
  onRelease(signal, () => node.classList.remove(name))
}

/** Borrow the stage in place. Only the bars, layers and desktop app roots belong to this view. */
export function mountControls(
  root: HTMLElement,
  stage: HTMLElement,
  wm: Windows,
  services: DesktopHost,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const doc = root.ownerDocument
  const surface = stage.parentElement!
  mark(root, 'waffle-desktop', signal)
  mark(surface, 'desktop-surface', signal)
  mark(stage, 'desktop-stage', signal)
  const hosted = services.desktops?.controls
  const bars = hosted ?? doc.createElement('div')
  const layer = doc.createElement('div')
  bars.className = 'desktop-controls'
  layer.className = 'desktop-layer'
  layer.tabIndex = -1
  layer.hidden = true
  if (!hosted) {
    surface.append(bars)
    onRelease(signal, () => bars.remove())
    onRelease(signal, () => layer.remove())
  }
  root.append(layer)

  const d = new Desktop(root, stage, layer, wm, services, signal)
  // Keep the original input until contextmenu takes focus. A secondary mouse press would
  // otherwise focus the taskbar button or blur a field before we can remember it.
  surface.addEventListener(
    'mousedown',
    (event) => {
      if (event.button !== SECONDARY_BUTTON) return
      if (event.target === stage || bars.contains(event.target as Node)) event.preventDefault()
    },
    { signal },
  )
  // Client and task handlers have first refusal when the event bubbles out of their roots.
  surface.addEventListener('contextmenu', (event) => openContext(d, event), { signal })
  // Removing a focused subtree during a popup's pagehide can crash WebKit.
  function release(dispose: () => void) {
    onRelease(signal, () => {
      if (hosted) window.setTimeout(dispose)
      else dispose()
    })
  }
  release(render(() => <Controls desktop={d} />, bars))
  release(render(() => <Panels desktop={d} />, layer))
  layer.addEventListener(
    'contextmenu',
    (event) => {
      const panel = d.activePanel()
      if (panel === Panel.Context || panel === Panel.Lock) event.preventDefault()
    },
    { signal },
  )
  layer.addEventListener(
    'click',
    (event) => {
      if (event.target === layer && d.activePanel() !== Panel.Lock) d.dismiss()
    },
    { signal },
  )
  return d
}
