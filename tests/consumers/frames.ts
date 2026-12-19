import { ResizeEdge, type DragHintBuilder, type FrameBuilder, type WindowRect } from '../../src/wm'
import { defaultFrame, defaultGrips } from '../../src/wm/defaults'

const ACTION = 'counter.increment'
const CONTEXT = 'Counter'

function nestedButton(parent: HTMLElement, glyph: string) {
  const button = parent.ownerDocument.createElement('button')
  button.type = 'button'
  const icon = parent.ownerDocument.createElement('span')
  icon.textContent = glyph
  button.append(icon)
  parent.append(button)
  return button
}

/** Only the article named Tools replaces its title. It keeps the stock resize grips. */
export const mixedFrame: FrameBuilder = (context) => {
  if (context.window.id !== 'Tools') return defaultFrame(context)
  const release = defaultGrips(context)
  const part = title(context)
  return {
    update: part.update,
    dispose() {
      part.dispose()
      release()
    },
  }
}

export const customFrame: FrameBuilder = (context) => {
  const { grips, window, bind } = context
  const doc = grips.ownerDocument
  const grip = doc.createElement('div')
  grip.className = 'grip'
  const hit = doc.createElement('span')
  hit.dataset.testid = `right-${window.id}`
  grip.append(hit)
  grips.append(grip)
  bind.edge(grip, ResizeEdge.Right)
  const part = title(context)
  return {
    update: part.update,
    dispose() {
      part.dispose()
      grip.remove()
    },
  }
}

/** Reuse the same title and buttons across presentations, as a host with committed refs can. */
const titles = new WeakMap<HTMLElement, ReturnType<typeof buildTitle>>()

function buildTitle(doc: Document) {
  const header = doc.createElement('header')
  header.className = 'example-title'
  const heading = doc.createElement('strong')
  const name = doc.createElement('span')
  heading.append(name)
  const field = doc.createElement('input')
  header.append(heading, field)
  const counter = nestedButton(header, '+')
  const value = doc.createElement('output')
  header.append(value)
  const toggle = nestedButton(header, '□')
  const close = nestedButton(header, '×')
  return { header, name, field, counter, value, toggle, close }
}

const title: FrameBuilder = ({ bar, window, bind, keys, signal }) => {
  const controls = titles.get(bar) ?? buildTitle(bar.ownerDocument)
  titles.set(bar, controls)
  const { header, name, field, counter, value, toggle, close } = controls
  name.dataset.testid = `title-${window.id}`
  field.value = ''
  value.value = '0'
  bar.append(header)
  bind.title(header)
  bind.control(field)
  bind.control(counter)
  bind.maximize(toggle)
  bind.close(close)
  let count = 0
  const increment = () => {
    value.value = String(++count)
    return true
  }
  counter.addEventListener('click', increment, { signal })
  keys.scope(counter, {
    context: CONTEXT,
    bindings: [{ keys: window.id === 'Tools' ? 'F8' : 'F9', command: ACTION, context: CONTEXT }],
    commands: { [ACTION]: increment },
  })
  let label: string | undefined
  return {
    update(view) {
      header.dataset.active = String(view.focused)
      toggle.setAttribute('aria-pressed', String(view.maximized))
      const action = view.maximized ? 'Restore' : 'Maximize'
      toggle.setAttribute('aria-label', `${action} ${view.label}`)
      if (label === view.label) return
      label = view.label
      name.textContent = label
      field.setAttribute('aria-label', `Edit ${label}`)
      counter.setAttribute('aria-label', `Count ${label}`)
      value.setAttribute('aria-label', `Total ${label}`)
      close.setAttribute('aria-label', `Close ${label}`)
    },
    dispose: () => header.remove(),
  }
}

function draw(mark: HTMLElement, rect: WindowRect | null) {
  mark.hidden = !rect
  if (!rect) return
  mark.style.translate = `${rect.x}px ${rect.y}px`
  mark.style.width = `${rect.width}px`
  mark.style.height = `${rect.height}px`
}

export const customHint: DragHintBuilder = ({ slot }) => {
  const origin = slot.ownerDocument.createElement('div')
  const target = slot.ownerDocument.createElement('div')
  origin.className = 'origin'
  target.className = 'destination'
  target.dataset.testid = 'destination'
  slot.append(origin, target)
  return {
    update(model) {
      draw(origin, model?.outline ?? null)
      draw(target, model?.target ?? null)
      target.textContent = model?.swap ? 'Swap' : 'Move'
    },
    dispose() {
      origin.remove()
      target.remove()
    },
  }
}
