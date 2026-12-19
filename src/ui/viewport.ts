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
function followKeyboard({ main, stage, touchKeys }: ViewportElements) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  let remaining = 0
  let last = 0
  let frame: number | null = null
  const draw = (distance: number) => {
    remaining = distance
    const value = distance ? `${distance}px` : ''
    stage.style.setProperty(TRAVEL, value)
    touchKeys.style.setProperty(TRAVEL, value)
  }
  const enabled = () =>
    !reduced.matches && !touchKeys.hidden && main.dataset.formFactor === FormFactor.Mobile
  const step = (now: number) => {
    frame = null
    const elapsed = Math.min(STEP_MS, Math.max(0, now - last))
    last = now
    const next = remaining * REMAINING_PER_STEP ** (elapsed / STEP_MS)
    if (next < REST_PX || !enabled()) return draw(0)
    draw(next)
    frame = requestAnimationFrame(step)
  }
  return (delta: number) => {
    if (delta <= 0 || !enabled()) {
      if (frame !== null) cancelAnimationFrame(frame)
      frame = null
      if (remaining) draw(0)
      return
    }
    draw(remaining + delta)
    if (frame !== null) return
    last = performance.now()
    frame = requestAnimationFrame(step)
  }
}

/** Whether focus is somewhere that can hold an on-screen keyboard open. */
function editing(): boolean {
  const active = document.activeElement
  return active instanceof HTMLElement && (active.isContentEditable || active.matches(TEXT_FIELD))
}

/**
 * Keeps `<main>` above the on-screen keyboard. Safari reports the height a closing keyboard gives
 * back a few frames late, so a smaller visual viewport only counts while a text field has focus.
 */
export function fitViewport(elements: ViewportElements, onFit: () => void) {
  const viewport = window.visualViewport
  if (!viewport) {
    window.addEventListener('resize', onFit)
    return
  }
  const { main } = elements
  const { style } = main
  const follow = followKeyboard(elements)
  const covered = () => viewport.height < document.documentElement.clientHeight
  const fit = () => {
    if (viewport.scale > NORMAL_SCALE) return
    const keyboard = covered() && editing()
    const before = main.clientHeight
    style.maxHeight = keyboard ? `${viewport.height}px` : ''
    style.top = keyboard ? `${viewport.offsetTop}px` : ''
    onFit()
    const delta = before - main.clientHeight
    if (delta || !keyboard) follow(keyboard ? delta : 0)
  }
  let pending = 0
  // Focus often leaves a text field and comes back at once, so it is read where it ends up, just
  // before the page is drawn.
  const focusMoved = () => {
    cancelAnimationFrame(pending)
    pending = requestAnimationFrame(() => {
      if (covered()) fit()
    })
  }
  viewport.addEventListener('resize', fit)
  viewport.addEventListener('scroll', fit)
  window.addEventListener('resize', fit)
  document.addEventListener('focusin', focusMoved)
  document.addEventListener('focusout', focusMoved)
  fit()
}
