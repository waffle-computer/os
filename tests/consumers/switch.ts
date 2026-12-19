import {
  CardLook,
  DEFAULT_VIEWPORT,
  MAIN_OUTPUT,
  WmCommandKind as Command,
  WmViews,
} from '../../src/wm'
import '../../src/wm/wm.css'
import { button, clock, engine, mounts, openWindows, run, showTabs, stage } from './tabs'

const page = new AbortController()
const origin = document.createElement('output')
origin.setAttribute('aria-label', 'Client origin')
const shortcuts = document.createElement('output')
shortcuts.setAttribute('aria-label', 'Terminal requests')
let count = 0
const views: WmViews = new WmViews({
  engine,
  clock,
  client: () => null,
  onNewTerminal: () => {
    shortcuts.value = String(++count)
  },
  onToggleConsole: () => {},
  onToggleOverview: () => views.toggleOverview(),
  onLayoutApplied: () => {},
  onWindowHeld: () => {},
})
const parts = { footer: { height: () => 0, picture: () => null, cover: () => {} } }
const viewport = { ...DEFAULT_VIEWPORT, width: 375, height: 667, coarsePointer: true }
let active = new AbortController()

function stock() {
  const { signal } = active
  const output = views.attachOutput(MAIN_OUTPUT, stage, signal)
  let binding = new AbortController()
  output.present(parts, binding.signal)
  const rebind = button(
    'Rebind',
    () => {
      binding.abort()
      binding = new AbortController()
      output.present(parts, binding.signal)
    },
    signal,
  )
  document.body.append(rebind)
  signal.addEventListener('abort', () => rebind.remove(), { once: true })
}

function locate() {
  const id = engine.frame.get().focusedId
  const place = id && views.placeOf(id)
  origin.value = place ? `${place.atRest.x}, ${place.atRest.y}` : ''
}

function replace() {
  active.abort()
  active = new AbortController()
}

function tabs() {
  replace()
  showTabs(active.signal)
}

function phone() {
  replace()
  stage.style.width = `${viewport.width}px`
  stage.style.height = `${viewport.height}px`
  run({ kind: Command.SetViewport, output: MAIN_OUTPUT, viewport })
  views.setCardLook(CardLook.SideBySide)
  stock()
}

for (const [id, node] of mounts) views.registerMount(id, node)
openWindows()
stock()
document.body.prepend(
  button('Tabs', tabs, page.signal),
  button('Phone', phone, page.signal),
  button('Picker', () => views.toggleOverview(), page.signal),
  button('Detach', () => active.abort(), page.signal),
  button('Locate', locate, page.signal),
  origin,
  shortcuts,
)
window.addEventListener(
  'pagehide',
  () => {
    active.abort()
    page.abort()
    for (const [id, node] of mounts) {
      run({ kind: Command.RemoveWindow, id })
      views.unregisterMount(id, node)
    }
  },
  { once: true },
)
