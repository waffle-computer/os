import { WindowStateKey, WmCommandKind, type FrameBuilder, type WmParts } from '../wm'
import { defaultGrips, defaultPicker, defaultDragHint } from '../wm/defaults'
import type { Windows } from './contracts'

function titleBar(wm: Windows): FrameBuilder {
  return (context) => {
    const { bind, bar, window: client } = context
    const doc = bar.ownerDocument
    const title = doc.createElement('span')
    const controls = doc.createElement('div')
    const add = (name: string, symbol: string) => {
      const button = doc.createElement('button')
      button.title = name
      button.setAttribute('aria-label', name)
      button.textContent = symbol
      controls.append(button)
      return button
    }
    controls.className = 'window-controls'
    title.className = 'window-title'
    bar.append(controls, title)
    bind.title(bar)
    const release = defaultGrips(context)
    bind.close(add('Close window', '×'))
    const minimize = add('Minimize', '−')
    bind.control(minimize)
    minimize.addEventListener(
      'click',
      () =>
        wm.engine.run([
          { kind: WmCommandKind.ToggleState, id: client.id, state: WindowStateKey.Minimized },
        ]),
      { signal: context.signal },
    )
    const zoom = add('Maximize', '+')
    bind.maximize(zoom)
    return {
      update(window) {
        if (title.textContent !== window.label) title.textContent = window.label
        const name = window.maximized ? 'Restore' : 'Maximize'
        if (zoom.title === name) return
        zoom.title = name
        zoom.setAttribute('aria-label', name)
      },
      dispose() {
        release()
        title.remove()
        controls.remove()
      },
    }
  }
}

export function desktopParts(wm: Windows, root: HTMLElement, animate: () => boolean): WmParts {
  return {
    animate,
    frame: titleBar(wm),
    picker: defaultPicker,
    dragHint: defaultDragHint,
    inputRoots: [root],
    pageKeys: true,
    footer: { height: () => 0, picture: () => null, cover: () => {} },
  }
}
