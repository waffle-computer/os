import { render } from '@solidjs/web'
import { App, Panel, type DesktopServices } from './contracts'
import { TopBar, Taskbar } from './bars'
import { Panels } from './panels'
import { openContext } from './context-menu'
import { Desktop } from './shell'
import '../wm/wm.css'
import '../wm/defaults.css'
import './styles.css'

export type { DesktopServices, ClientProps, WindowEvents } from './contracts'

const SECONDARY_BUTTON = 2

function Controls({ desktop: d }: { desktop: Desktop }) {
  return (
    <>
      <TopBar desktop={d} />
      <Taskbar desktop={d} />
      <div class='desktop-notice' role='status' hidden={!d.message()}>
        {d.message()}
      </div>
    </>
  )
}

/** Attach to an empty, sized host. The caller owns the filesystem and settings lifetimes. */
export function mountDesktop(root: HTMLElement, services: DesktopServices) {
  const controller = new AbortController()
  const { signal } = controller
  const doc = root.ownerDocument
  const surface = doc.createElement('div')
  const stage = doc.createElement('main')
  const bars = doc.createElement('div')
  const layer = doc.createElement('div')
  root.classList.add('waffle-desktop')
  surface.className = 'desktop-surface'
  stage.className = 'desktop-stage'
  stage.setAttribute('aria-label', 'Workspace')
  bars.className = 'desktop-controls'
  layer.className = 'desktop-layer'
  layer.tabIndex = -1
  layer.hidden = true
  surface.append(stage, bars)
  root.append(surface, layer)
  try {
    const d = new Desktop(surface, stage, layer, services, signal)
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
    const controls = render(() => <Controls desktop={d} />, bars)
    signal.addEventListener('abort', controls, { once: true })
    const panels = render(() => <Panels desktop={d} />, layer)
    signal.addEventListener('abort', panels, { once: true })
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
    d.clients.open(App.Terminal)
  } catch (error) {
    dispose()
    throw error
  }
  function dispose() {
    if (signal.aborted) return
    controller.abort()
    surface.remove()
    layer.remove()
    root.classList.remove('waffle-desktop')
  }
  return dispose
}
