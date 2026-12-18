const NORMAL_SCALE = 1.01
const TEXT_FIELD = 'input, textarea'

/** Whether focus is somewhere that can hold an on-screen keyboard open. */
function editing(): boolean {
  const active = document.activeElement
  return active instanceof HTMLElement && (active.isContentEditable || active.matches(TEXT_FIELD))
}

/**
 * Keeps `<main>` above the on-screen keyboard. Safari reports the height a closing keyboard gives
 * back a few frames late, so a smaller visual viewport only counts while a text field has focus.
 */
export function fitViewport(onFit?: () => void) {
  const viewport = window.visualViewport
  if (!viewport) {
    if (onFit) window.addEventListener('resize', onFit)
    return
  }
  const { style } = document.querySelector('main')!
  const covered = () => viewport.height < document.documentElement.clientHeight
  const fit = () => {
    if (viewport.scale > NORMAL_SCALE) return
    const keyboard = covered() && editing()
    style.maxHeight = keyboard ? `${viewport.height}px` : ''
    style.top = keyboard ? `${viewport.offsetTop}px` : ''
    onFit?.()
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
