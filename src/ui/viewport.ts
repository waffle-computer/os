import { FormFactor } from '../wm'

const NORMAL_SCALE = 1.01
const TEXT_FIELD = 'input, textarea'
const TRAVEL = '--wos-keyboard-travel'
const STEP_MS = 1000 / 60
const REMAINING_PER_STEP = 0.7
const REST_PX = 0.5

interface ViewportElements {
  readonly main: HTMLElement
  readonly stage: HTMLElement
  readonly touchKeys: HTMLElement
}

/** Safari can pause drawing while the keyboard rises. Advance at most one step per draw. */
function followKeyboard({ main, stage, touchKeys }: ViewportElements, signal: AbortSignal) {
  const view = main.ownerDocument.defaultView!
  const stageTravel = stage.style.getPropertyValue(TRAVEL)
  const keysTravel = touchKeys.style.getPropertyValue(TRAVEL)
  const reduced = view.matchMedia('(prefers-reduced-motion: reduce)')
  let remaining = 0
  let last = 0
  let frame: number | null = null
  const draw = (distance: number) => {
    remaining = distance
    const value = distance ? `${distance}px` : ''
    stage.style.setProperty(TRAVEL, value || stageTravel)
    touchKeys.style.setProperty(TRAVEL, value || keysTravel)
  }
  const stop = () => {
    if (frame !== null) view.cancelAnimationFrame(frame)
    frame = null
    if (remaining) draw(0)
  }
  signal.addEventListener('abort', stop, { once: true })
  const enabled = () =>
    !reduced.matches && !touchKeys.hidden && main.dataset.formFactor === FormFactor.Mobile
  const step = (now: number) => {
    if (signal.aborted) return
    frame = null
    const elapsed = Math.min(STEP_MS, Math.max(0, now - last))
    last = now
    const next = remaining * REMAINING_PER_STEP ** (elapsed / STEP_MS)
    if (next < REST_PX || !enabled()) return draw(0)
    draw(next)
    frame = view.requestAnimationFrame(step)
  }
  return (delta: number) => {
    if (delta <= 0 || !enabled()) return stop()
    draw(remaining + delta)
    if (frame !== null) return
    last = view.performance.now()
    frame = view.requestAnimationFrame(step)
  }
}

/** Whether focus is somewhere that can hold an on-screen keyboard open. */
function editing(doc: Document): boolean {
  const active = doc.activeElement
  return (
    active instanceof doc.defaultView!.HTMLElement &&
    (active.isContentEditable || active.matches(TEXT_FIELD))
  )
}

/**
 * Keeps `<main>` above the on-screen keyboard. Safari reports the height a closing keyboard gives
 * back a few frames late, so a smaller visual viewport only counts while a text field has focus.
 */
export function fitViewport(
  elements: ViewportElements,
  onFit: () => void,
  signal: AbortSignal,
): void {
  signal.throwIfAborted()
  const { main } = elements
  const { style, ownerDocument: doc } = main
  const view = doc.defaultView!
  const viewport = view.visualViewport
  if (!viewport) {
    view.addEventListener('resize', onFit, { signal })
    return
  }
  const { maxHeight, top } = style
  const follow = followKeyboard(elements, signal)
  const covered = () => viewport.height < doc.documentElement.clientHeight
  const fit = () => {
    if (signal.aborted || viewport.scale > NORMAL_SCALE) return
    const keyboard = editing(doc) && covered()
    if (!keyboard) {
      if (style.maxHeight !== maxHeight) style.maxHeight = maxHeight
      if (style.top !== top) style.top = top
      onFit()
      if (!signal.aborted) follow(0)
      return
    }
    const before = main.clientHeight
    style.maxHeight = `${viewport.height}px`
    style.top = `${viewport.offsetTop}px`
    onFit()
    if (signal.aborted) return
    const delta = before - main.clientHeight
    if (delta) follow(delta)
  }
  let pending: number | null = null
  // Focus often leaves a text field and comes back at once, so read it just before drawing.
  const focusMoved = () => {
    if (signal.aborted || pending !== null) return
    pending = view.requestAnimationFrame(() => {
      pending = null
      if (!signal.aborted && covered()) fit()
    })
  }
  signal.addEventListener(
    'abort',
    () => {
      if (pending !== null) view.cancelAnimationFrame(pending)
      style.maxHeight = maxHeight
      style.top = top
    },
    { once: true },
  )
  viewport.addEventListener('resize', fit, { signal })
  viewport.addEventListener('scroll', fit, { signal })
  view.addEventListener('resize', fit, { signal })
  doc.addEventListener('focusin', focusMoved, { signal })
  doc.addEventListener('focusout', focusMoved, { signal })
  fit()
}
