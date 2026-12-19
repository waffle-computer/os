import type { WindowRect } from '../contract'
import type { DragHintBuilder } from './decoration'

const Mark = {
  Outline: 'wos-wm-outline',
  Hint: 'wos-wm-hint',
  Shown: 'is-shown',
  Sliding: 'is-sliding',
  Trading: 'is-trading',
} as const

function place(el: HTMLElement, { x, y, width, height }: WindowRect): void {
  el.style.translate = `${x}px ${y}px`
  el.style.width = `${width}px`
  el.style.height = `${height}px`
}

export const defaultDragHint: DragHintBuilder = ({ slot }) => {
  const outline = slot.ownerDocument.createElement('div')
  const hint = slot.ownerDocument.createElement('div')
  outline.className = Mark.Outline
  hint.className = Mark.Hint
  function dispose() {
    outline.remove()
    hint.remove()
  }
  return {
    update(model) {
      if (!model) return dispose()
      if (!outline.parentElement) slot.append(outline, hint)
      place(outline, model.outline)
      outline.classList.toggle(Mark.Trading, model.swap)
      hint.classList.toggle(Mark.Shown, model.target !== null)
      if (!model.target) return
      hint.classList.toggle(Mark.Sliding, model.slide)
      place(hint, model.target)
    },
    dispose,
  }
}
