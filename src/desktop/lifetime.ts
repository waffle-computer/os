/** An initializer may synchronously retire the presentation before returning its disposer. */
export function onRelease(signal: AbortSignal, dispose: () => void) {
  if (signal.aborted) {
    dispose()
    signal.throwIfAborted()
  }
  signal.addEventListener('abort', dispose, { once: true })
}

/** A hidden panel or a fading client can still own the keyboard during the next focus decision. */
export function releaseFocus(root: HTMLElement) {
  const active = root.ownerDocument.activeElement
  if (!active || !root.contains(active)) return
  if ('blur' in active && typeof active.blur === 'function') active.blur()
}
