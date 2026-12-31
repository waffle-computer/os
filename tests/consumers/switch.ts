import { defaultWindowParts } from '../../src/wm/defaults'
import {
  CardLook,
  DEFAULT_VIEWPORT,
  LayerKind,
  MAIN_OUTPUT,
  PickerMotion,
  type PickerParts,
  WmCommandKind as Command,
  WmViews,
  type WmOutput,
  type WmParts,
} from '../../src/wm'
import '../../src/wm/wm.css'
import '../../src/wm/defaults.css'
import { customFrame, customHint, mixedFrame } from './frames'
import { pickerExample } from './picker'
import { button, clock, effects, engine, mounts, openWindows, run, showTabs, stage } from './tabs'

const page = new AbortController()
const origin = document.createElement('output')
origin.setAttribute('aria-label', 'Client origin')

const toolbar = document.createElement('header')
const shortcuts = document.createElement('output')
shortcuts.setAttribute('aria-label', 'Terminal requests')
const outside = document.createElement('input')
outside.setAttribute('aria-label', 'Other application')
const chosen = document.createElement('output')
chosen.setAttribute('aria-label', 'Selected window')
const menu = button('Menu item', () => {}, page.signal)
menu.hidden = true
const MENU = 'menu'
let count = 0
const views: WmViews = new WmViews({
  engine,
  clock,
  client: () => null,
  onNewTerminal: () => {
    shortcuts.value = String(++count)
  },
  onToggleOverview: () => views.toggleOverview(),
  onLayoutApplied: () => {},
  onWindowHeld: () => {},
})
effects.focusChanged = (id) => {
  chosen.value = id ?? ''
  if (id === null) return
  const field = mounts.get(id)?.querySelector('input')
  if (!field) return
  engine.frame.flush()
  const active = document.activeElement
  if (active === document.body || stage.contains(active)) field.focus({ preventScroll: true })
}
effects.arranged = (report) => views.arranged(report)
effects.closeRequested = (id) => {
  const mount = mounts.get(id)
  if (!mount) return
  engine.run([{ kind: Command.RemoveWindow, id }])
  views.unregisterMount(id, mount)
  mounts.delete(id)
}
effects.layerDismissed = (layer) => {
  if (layer.id === MENU) menu.hidden = true
}

function locate() {
  const id = engine.frame.get().focusedId
  const place = id && views.placeOf(id)
  origin.value = place ? `${place.atRest.x}, ${place.atRest.y}` : ''
}

const stock: WmParts = {
  ...defaultWindowParts,
  inputRoots: [toolbar],
  pageKeys: true,
  footer: { height: () => 0, picture: () => null, cover: () => {} },
}
const phoneViewport = { ...DEFAULT_VIEWPORT, width: 375, height: 667, coarsePointer: true }
let active = new AbortController()
let presentation: AbortController | undefined
let current = stock
let output: WmOutput | undefined

function detach() {
  active.abort()
  output = undefined
}

function present(parts: WmParts, viewport = DEFAULT_VIEWPORT) {
  presentation?.abort()
  if (!output) {
    detach()
    active = new AbortController()
    output = views.attachOutput(MAIN_OUTPUT, stage, active.signal)
  }
  stage.style.width = `${viewport.width}px`
  stage.style.height = `${viewport.height}px`
  run({ kind: Command.SetViewport, output: MAIN_OUTPUT, viewport })
  current = parts
  rebind()
}

function rebind() {
  if (!output) return
  presentation?.abort()
  presentation = new AbortController()
  output.present(current, presentation.signal)
}

function tabs() {
  detach()
  active = new AbortController()
  showTabs(active.signal)
}

const example = pickerExample(views, page.signal)
const query = new URLSearchParams(location.search)
const gap = query.get('gapPx')

function phone(picker: PickerParts = stock.picker) {
  views.setCardLook(CardLook.SideBySide)
  if (gap === null) return present({ ...stock, picker }, phoneViewport)
  const fitted = { ...picker, gapPx: Number(gap) }
  present({ ...stock, picker: fitted }, { ...phoneViewport, width: 390, height: 800 })
}

function fitKeyboard() {
  const viewport = { ...phoneViewport, keyboardInsetBottom: 315 }
  run({ kind: Command.SetViewport, output: MAIN_OUTPUT, viewport })
}

function openMenu() {
  if (!output) return
  run({
    kind: Command.OpenLayer,
    layer: {
      kind: LayerKind.Launcher,
      id: MENU,
      parentId: null,
      connectionGen: null,
      holdsFocus: false,
      dismissOnOutside: true,
      dismissOnEscape: true,
    },
  })
  menu.hidden = false
  menu.focus()
}

for (const title of query.getAll('window')) {
  const article = document.createElement('article')
  article.textContent = title
  mounts.set(title, article)
}
for (const [id, node] of mounts) views.registerMount(id, node)
views.registerLayerElement(MENU, menu, page.signal)
openWindows()
present(stock)
toolbar.append(
  button('Tabs', tabs, page.signal),
  button('Phone', () => phone(), page.signal),
  button('Custom phone', () => phone(example.picker), page.signal),
  button(
    'Instant phone',
    () => phone({ ...example.picker, motion: PickerMotion.Instant }),
    page.signal,
  ),
  button('Fit keyboard', fitKeyboard, page.signal),
  ...example.controls,
  button('Picker', () => views.toggleOverview(), page.signal),
  button('Detach', detach, page.signal),
  button('Stock', () => present(stock), page.signal),
  button('Mixed', () => present({ ...stock, frame: mixedFrame }), page.signal),
  button(
    'Custom',
    () => present({ ...stock, frame: customFrame, dragHint: customHint }),
    page.signal,
  ),
  button('Menu', openMenu, page.signal),
  menu,
  button('Locate', locate, page.signal),
  button('Rebind', rebind, page.signal),
  origin,
  shortcuts,
  chosen,
)
document.body.prepend(outside, toolbar)
window.addEventListener(
  'pagehide',
  () => {
    detach()
    page.abort()
    for (const [id, node] of mounts) {
      run({ kind: Command.RemoveWindow, id })
      views.unregisterMount(id, node)
    }
  },
  { once: true },
)
