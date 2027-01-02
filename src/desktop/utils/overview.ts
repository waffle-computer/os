import type { OutputView, WindowView } from '../../wm'

const DRAG_DISTANCE = 6
const PERCENT = 100
type Destination = (id: string, index: number) => void

function stopDragClick(event: MouseEvent) {
  // Keyboard activation has no click count.
  if (event.detail) event.stopImmediatePropagation()
}

export function drag(press: PointerEvent, owner: AbortSignal | undefined, drop: Destination) {
  if (!owner || owner.aborted || !press.isPrimary || press.button !== 0) return
  const node = press.currentTarget as HTMLElement
  // A cancelled drag may have produced no click.
  node.removeEventListener('click', stopDragClick, true)
  const doc = node.ownerDocument
  const lifetime = new AbortController()
  const signal = AbortSignal.any([owner, lifetime.signal])
  const [x, y] = [press.clientX, press.clientY]
  node.setPointerCapture(press.pointerId)
  let destination: HTMLElement | null = null
  let moved = false
  const mark = (to: HTMLElement | null) => {
    if (to === destination) return
    destination?.removeAttribute('data-drop')
    destination = to
    if (to) to.dataset.drop = 'true'
  }
  const cancel = () => {
    mark(null)
    node.style.removeProperty('translate')
    delete node.dataset.held
    lifetime.abort()
  }
  const targetAt = (e: PointerEvent) =>
    doc
      .elementsFromPoint(e.clientX, e.clientY)
      .find(
        (n): n is HTMLElement => n instanceof HTMLElement && n.hasAttribute('data-workspace'),
      ) ?? null
  node.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerId !== press.pointerId) return
      const dx = e.clientX - x,
        dy = e.clientY - y
      if (!moved) {
        if (Math.hypot(dx, dy) < DRAG_DISTANCE) return
        moved = true
        node.dataset.held = 'true'
        // After capture loss the native click can arrive before pointerup.
        node.addEventListener('click', stopDragClick, { capture: true, once: true, signal: owner })
      }
      node.style.translate = dx + 'px ' + dy + 'px'
      mark(targetAt(e))
    },
    { signal },
  )
  const finish = (target: HTMLElement | null) => {
    if (signal.aborted) return
    cancel()
    if (!moved || !node.isConnected) return
    if (target?.dataset.workspace) drop(target.dataset.workspace, Number(target.dataset.index))
  }
  // The last mouse move can lose capture before release over a different card.
  doc.addEventListener(
    'pointerup',
    (e) => {
      if (e.pointerId === press.pointerId) finish(targetAt(e))
    },
    { signal, capture: true },
  )
  node.addEventListener(
    'lostpointercapture',
    (e) => {
      if (e.pointerType !== 'mouse' || e.buttons) return cancel()
      requestAnimationFrame(() => requestAnimationFrame(() => finish(destination)))
    },
    { signal },
  )
  node.addEventListener('pointercancel', cancel, { signal })
  doc.defaultView?.addEventListener('blur', cancel, { signal })
}

export function thumbnail(w: WindowView, output: OutputView) {
  const { width, height } = output.viewport
  const offset = w.visible ? (output.scrollLeft ?? 0) : 0
  const { rect } = w
  const percent = (n: number, dim: number) => (n / Math.max(dim, 1)) * PERCENT + '%'
  return {
    width: percent(rect.width, width),
    height: percent(rect.height, height),
    left: percent(rect.x - offset, width),
    top: percent(rect.y, height),
    'z-index': String(w.zIndex),
  }
}
