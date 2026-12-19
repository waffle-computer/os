import {
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  WmCommandKind as Command,
  WmEngine,
  type FrameClock,
  type WmCommand,
  type WmEffectsPort,
  type WmFrame,
} from '../../src/wm/core'

const noop = () => {}
export const clock: FrameClock = {
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
}
export const effects: WmEffectsPort = {
  configure: noop,
  focusChanged: noop,
  focusRefreshed: noop,
  closeRequested: noop,
  layerDismissed: noop,
  arranged: noop,
}
export const engine = new WmEngine(effects, { clock, titleBarHeightPx: 44 })

export const stage = document.createElement('main')
const nav = document.createElement('nav')
const layout = document.createElement('output')
layout.setAttribute('aria-label', 'Layout')
document.body.append(nav, layout, stage)
export const mounts = new Map(
  ['Notes', 'Tools'].map((title) => {
    const article = document.createElement('article')
    article.textContent = title
    return [title, article] as const
  }),
)

export function run(...commands: WmCommand[]) {
  engine.run(commands)
  engine.frame.flush()
}

export function openWindows() {
  const windows = Array.from(mounts.keys(), (id) => ({
    kind: Command.AddWindow,
    id,
    title: id,
    windowKind: WindowKind.Terminal,
    restoreKey: id,
  }))
  run(...windows)
}

export function button(label: string, action: () => void, signal: AbortSignal) {
  const control = document.createElement('button')
  control.textContent = label
  control.addEventListener('click', action, { signal })
  return control
}

/** This presentation has no dependency on the stock view or its stylesheet. */
export function showTabs(signal: AbortSignal) {
  const tabs = new Map<string, HTMLButtonElement>()
  for (const id of engine.frame.get().windows.keys()) {
    const tab = button(id, () => run({ kind: Command.Focus, id }), signal)
    tabs.set(id, tab)
    nav.append(tab)
  }
  nav.append(
    button(
      'Tile',
      () =>
        run({
          kind: Command.SetLayout,
          output: MAIN_OUTPUT,
          layout: LayoutMode.Tiling,
        }),
      signal,
    ),
  )
  const draw = (frame: WmFrame) => {
    layout.value = frame.outputs.get(MAIN_OUTPUT)!.layout
    for (const [id, tab] of tabs) tab.setAttribute('aria-pressed', String(frame.focusedId === id))
    const active = mounts.get(frame.focusedId ?? '')
    if (active && stage.firstChild !== active) stage.replaceChildren(active)
  }
  signal.addEventListener(
    'abort',
    () => {
      layout.value = ''
      nav.replaceChildren()
      stage.replaceChildren()
    },
    { once: true },
  )
  engine.frame.subscribe(draw, signal)
  draw(engine.frame.get())
}
