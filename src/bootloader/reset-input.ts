const PRIMARY_BUTTON = 0
const NON_POINTER_CLICK = 0

/**
 * Chromium can adjust the pointer target. WebKit can move only the later mouse
 * events, even from outside the frame. Check both ends of the original press.
 */
export function guardResetPresses(button: HTMLButtonElement, signal: AbortSignal): void {
  const doc = button.ownerDocument
  const capture = { capture: true, signal }
  let pointer: number | null = null
  let released = false

  function clear(): void {
    pointer = null
    released = false
  }

  function direct(event: PointerEvent): boolean {
    if (!event.isPrimary || event.button !== PRIMARY_BUTTON) return false
    return button.contains(doc.elementFromPoint(event.clientX, event.clientY))
  }

  function down(event: PointerEvent): void {
    clear()
    if (direct(event)) pointer = event.pointerId
  }

  function up(event: PointerEvent): void {
    released = pointer === event.pointerId && direct(event)
    pointer = null
  }

  function preventIndirectFocus(event: MouseEvent): void {
    if (pointer === null && !released) event.preventDefault()
  }

  function click(event: MouseEvent): void {
    // Keyboard and assistive activation have no pointer sequence.
    const allowed = released || event.detail === NON_POINTER_CLICK
    clear()
    if (allowed) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  doc.addEventListener('pointerdown', down, capture)
  doc.addEventListener('pointerup', up, capture)
  doc.addEventListener('pointercancel', clear, capture)
  button.addEventListener('mousedown', preventIndirectFocus, capture)
  button.addEventListener('click', click, capture)
}
