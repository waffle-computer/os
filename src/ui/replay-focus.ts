/** A console can remain unfocused in Firefox just after its mount leaves inert. Only an
 * unclaimed document may give that same attachment one more chance at the next paint. */
export function focusReplayedConsole(
  mount: HTMLElement,
  binding: AbortSignal,
  mayRetry: () => boolean,
  focus: () => void,
  pending: AbortController,
): void {
  const doc = mount.ownerDocument
  const win = doc.defaultView
  const free = () =>
    doc.activeElement === doc.body &&
    doc.visibilityState === 'visible' &&
    doc.hasFocus() &&
    mount.isConnected &&
    !mount.inert &&
    mayRetry()
  // Ordinary focus stays synchronous. Only arm a check for a visible, unclaimed page.
  if (!win || !free()) return focus()

  const { signal } = pending
  const cancel = () => pending.abort()
  const options = { signal, capture: true }
  for (const type of [
    'focusin',
    'pointerdown',
    'pointerup',
    'keydown',
    'keyup',
    'beforeinput',
    'input',
    'paste',
    'compositionstart',
    'click',
    'wheel',
    'visibilitychange',
  ])
    doc.addEventListener(type, cancel, options)
  win.addEventListener('blur', cancel, { signal })
  win.addEventListener('pagehide', cancel, { signal })
  binding.addEventListener('abort', cancel, { signal })

  try {
    focus()
  } catch (error) {
    cancel()
    throw error
  }
  if (signal.aborted || !free()) return cancel()
  const frame = win.requestAnimationFrame(() => {
    if (signal.aborted) return
    cancel()
    if (free()) focus()
  })
  signal.addEventListener('abort', () => win.cancelAnimationFrame(frame), { once: true })
}
