import { ResizeEdge, WindowKind } from './contract'
import { WmShortcut } from './sensors/catalogue'
import { withShortcut } from './sensors/shortcuts'
import type { FrameBindings } from './sensors/parts'
import type { FrameBuilder, FrameContext } from './view/decoration'
import { defaultDragHint } from './view/default-hint'
import { defaultPicker } from './view/default-picker'

export { defaultDragHint, defaultPicker }

const HANDLES = [
  ['wos-resize-e', ResizeEdge.Right],
  ['wos-resize-s', ResizeEdge.Bottom],
  ['wos-resize-se', ResizeEdge.BottomRight],
  ['wos-resize-w', ResizeEdge.Left],
  ['wos-resize-n', ResizeEdge.Top],
  ['wos-resize-sw', ResizeEdge.BottomLeft],
  ['wos-resize-ne', ResizeEdge.TopRight],
  ['wos-resize-nw', ResizeEdge.TopLeft],
] as const

function button(parent: HTMLElement, name: string, label: string, bind: FrameBindings['control']) {
  const el = parent.ownerDocument.createElement('button')
  el.type = 'button'
  el.className = `wos-win-btn ${name}`
  el.setAttribute('aria-label', label)
  el.title = label
  parent.append(el)
  bind(el)
  return el
}

/** Add the eight stock grips to any title. */
export function defaultGrips({ grips, bind }: FrameContext): () => void {
  const handles = HANDLES.map(([className, edge]) => {
    const handle = grips.ownerDocument.createElement('div')
    handle.className = `wos-resize-handle ${className}`
    grips.append(handle)
    const unbind = bind.edge(handle, edge)
    return () => {
      unbind()
      handle.remove()
    }
  })
  return () => {
    for (const remove of handles) remove()
  }
}

export const defaultFrame: FrameBuilder = (context) => {
  const { bar, window, bind, keys } = context
  const doc = bar.ownerDocument
  const wayland = window.kind === WindowKind.Wayland
  const shortcut = keys.label(WmShortcut.ToggleMaximize)
  const normal = withShortcut('Maximize', shortcut)
  const restore = withShortcut('Restore', shortcut)
  bar.classList.add('wos-default-bar')
  if (wayland) bar.classList.add('wayland-titlebar')
  bind.title(bar)
  const title = doc.createElement('span')
  title.className = wayland ? 'wos-win-title wayland-title' : 'wos-win-title'
  const controls = doc.createElement('div')
  controls.className = 'wos-win-controls'
  bar.append(title, controls)
  if (!wayland) {
    const full = withShortcut('Full screen', keys.label(WmShortcut.ToggleFullscreen))
    button(controls, 'wos-win-fullscreen', full, bind.fullscreen)
  }
  const maximize = button(controls, 'wos-win-max', normal, bind.maximize)
  const close = button(controls, 'wos-win-close', 'Close window', bind.close)
  if (wayland) close.classList.add('wayland-close')
  close.textContent = '×'
  const release = defaultGrips(context)
  let label: string | undefined
  let maximized: boolean | undefined
  return {
    update(view) {
      if (label !== view.label) {
        label = view.label
        title.textContent = label
      }
      if (maximized === view.maximized) return
      maximized = view.maximized
      maximize.setAttribute('aria-pressed', String(maximized))
      maximize.title = maximized ? restore : normal
      maximize.setAttribute('aria-label', maximize.title)
    },
    dispose() {
      release()
      title.remove()
      controls.remove()
      bar.classList.remove('wayland-titlebar')
      bar.classList.remove('wos-default-bar')
    },
  }
}

export const defaultWindowParts = {
  frame: defaultFrame,
  dragHint: defaultDragHint,
  picker: defaultPicker,
} as const
